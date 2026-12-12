mod auth;
mod signal;
mod saves;

use axum::{Router, Json, body::Bytes, extract::{State, ConnectInfo}, http::{StatusCode, HeaderValue, Method, HeaderMap}, response::{IntoResponse, Response}, routing::{get, post}};
use serde_json::{Value, json};
use sqlx::{PgPool, postgres::PgPoolOptions};
use std::{env, net::SocketAddr, sync::{Arc, Mutex}, collections::HashMap, time::{Duration, Instant}};
use tokio::{sync::Semaphore, net::TcpListener};
use tower_http::cors::{CorsLayer, AllowOrigin};
use uuid::Uuid;

pub type ApiResult<T> = Result<T, ApiError>;
pub struct ApiError(pub StatusCode, pub &'static str);
impl IntoResponse for ApiError {
 fn into_response(self) -> Response { (self.0, Json(json!({"error":self.1}))).into_response() }
}
impl From<sqlx::Error> for ApiError {
 fn from(err: sqlx::Error) -> Self {
  tracing::warn!(code=err.as_database_error().and_then(|e|e.code()).as_deref().unwrap_or("database"), "database operation failed");
  Self(StatusCode::SERVICE_UNAVAILABLE, "数据库暂时不可用，请稍后重试")
 }
}
pub fn bad(s: &'static str)->ApiError { ApiError(StatusCode::BAD_REQUEST,s) }
pub fn unavailable(s: &'static str)->ApiError { ApiError(StatusCode::SERVICE_UNAVAILABLE,s) }
pub fn parse(bytes:&Bytes)->ApiResult<Value> {
 if bytes.len()>16384 { return Err(ApiError(StatusCode::PAYLOAD_TOO_LARGE,"请求过大")); }
 if bytes.is_empty(){return Ok(json!({}));}
 let v:Value=serde_json::from_slice(bytes).map_err(|_|bad("请求不是有效的 JSON"))?;
 if !v.is_object(){return Err(bad("请求必须是 JSON 对象"));} Ok(v)
}
pub fn text<'a>(v:&'a Value,k:&str)->&'a str { v.get(k).and_then(Value::as_str).unwrap_or("") }
pub fn setting(name:&str,default:&str)->String { env::var(name).unwrap_or_else(|_|default.into()) }
pub fn number(name:&str,default:u64)->u64 { env::var(name).ok().and_then(|v|v.parse().ok()).unwrap_or(default) }

pub struct Limits { entries:Mutex<HashMap<String,(Instant,u32)>> }
impl Limits {
 pub fn check(&self,key:String,max:u32,period:Duration)->ApiResult<()> {
  let mut entries=self.entries.lock().unwrap_or_else(|e|e.into_inner());
  if entries.len()>=4096 {entries.retain(|_,v|v.0.elapsed()<Duration::from_secs(900));}
  if !entries.contains_key(&key) && entries.len()>=4096 {return Err(ApiError(StatusCode::TOO_MANY_REQUESTS,"请求过多，请稍后重试"));}
  let e=entries.entry(key).or_insert((Instant::now(),0));
  if e.0.elapsed()>=period{*e=(Instant::now(),0);}
  if e.1>=max{return Err(ApiError(StatusCode::TOO_MANY_REQUESTS,"请求过多，请稍后重试"));} e.1+=1; Ok(())
 }
}
#[derive(Clone)]
pub struct App {
 pub pool:PgPool,
 pub hash_slots:Arc<Semaphore>,
 pub socket_slots:Arc<Semaphore>,
 pub upload_slots:Arc<Semaphore>,
 pub active_uploads:Arc<Mutex<std::collections::HashSet<Uuid>>>,
 pub limits:Arc<Limits>,
 pub rooms:Arc<tokio::sync::RwLock<HashMap<String,signal::Room>>>,
 pub origins:Arc<Vec<String>>,
 pub ice:Value,
 pub webdav:Option<Arc<saves::WebDav>>,
 pub client:reqwest::Client,
 pub dummy_hash:Arc<String>,
 pub trust_proxy:bool,
}
impl App {
 pub fn client_ip(&self,peer:SocketAddr,headers:&HeaderMap)->String {
  if self.trust_proxy {if let Some(ip)=headers.get("x-real-ip").and_then(|h|h.to_str().ok()).and_then(|h|h.parse::<std::net::IpAddr>().ok()){return ip.to_string();}}
  peer.ip().to_string()
 }
}
async fn health()->Json<Value>{Json(json!({"status":"ok","service":"webmc"}))}
async fn ready(State(app):State<App>)->ApiResult<Json<Value>>{
 tokio::time::timeout(Duration::from_secs(3),sqlx::query("SELECT 1").execute(&app.pool)).await.map_err(|_|unavailable("数据库连接超时"))??;
 Ok(Json(json!({"status":"ready"})))
}
async fn capabilities(State(app):State<App>)->Json<Value>{Json(json!({"auth":"password","webrtc":true,"cloudSaves":app.webdav.is_some(),"maxUploadBytes":saves::MAX_UPLOAD,"dedicatedGameServer":false}))}
async fn gate()->Json<Value>{Json(json!({"follow":false,"triple":false,"videos":[],"aiVideos":[],"requireAccount":true}))}
async fn legacy_cloud()->ApiError{ApiError(StatusCode::NOT_IMPLEMENTED,"此服务使用 /api/saves 存档接口，请更新客户端；WebDAV 未配置时云存档不可用")}
async fn shutdown(app:App){
 let mut term=tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).expect("SIGTERM");
 tokio::select!{_=tokio::signal::ctrl_c()=>{},_=term.recv()=>{}}
 tracing::info!("shutting down");
 let rooms=app.rooms.read().await; for room in rooms.values(){room.close();}
}
#[tokio::main(worker_threads=2)]
async fn main()->anyhow::Result<()>{
 if env::args().nth(1).as_deref()==Some("healthcheck") {
  use std::io::{Read,Write};
  let ok=(|| -> std::io::Result<bool>{let mut s=std::net::TcpStream::connect_timeout(&SocketAddr::from(([127,0,0,1],number("PORT",8080) as u16)),Duration::from_secs(3))?;s.set_read_timeout(Some(Duration::from_secs(4)))?;s.write_all(b"GET /readyz HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")?;let mut b=[0u8;32];let n=s.read(&mut b)?;Ok(String::from_utf8_lossy(&b[..n]).starts_with("HTTP/1.1 200"))})();
  std::process::exit(if ok.unwrap_or(false){0}else{1});
 }
 tracing_subscriber::fmt().with_env_filter(tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_|"info".into())).init();
 let url=env::var("DATABASE_URL")?;
 let pool=PgPoolOptions::new().min_connections(0).max_connections(3).acquire_timeout(Duration::from_secs(5)).idle_timeout(Duration::from_secs(120)).connect(&url).await?;
 sqlx::migrate!().run(&pool).await?;
 let origins:Vec<String>=setting("ALLOWED_ORIGINS","").split(',').map(str::trim).filter(|s|!s.is_empty()).map(str::to_owned).collect();
 anyhow::ensure!(!origins.iter().any(|s|s=="*"),"ALLOWED_ORIGINS must contain explicit origins");
 let allowed:Vec<HeaderValue>=origins.iter().map(|s|s.parse()).collect::<Result<_,_>>()?;
 let ice:Value=serde_json::from_str(&setting("ICE_SERVERS_JSON",r#"[{"urls":["stun:stun.cloudflare.com:3478"]}]"#))?;
 anyhow::ensure!(ice.is_array(),"ICE_SERVERS_JSON must be an array");
 let dummy_hash=tokio::task::spawn_blocking(||auth::hash_password("unused-dummy-password")).await??;
 let app=App{pool:pool.clone(),hash_slots:Arc::new(Semaphore::new(2)),socket_slots:Arc::new(Semaphore::new(128)),upload_slots:Arc::new(Semaphore::new(2)),active_uploads:Arc::new(Mutex::new(Default::default())),limits:Arc::new(Limits{entries:Mutex::new(HashMap::new())}),rooms:Arc::new(tokio::sync::RwLock::new(HashMap::new())),origins:Arc::new(origins),ice:json!({"iceServers":ice,"relayOnly":false}),webdav:saves::WebDav::from_env()?.map(Arc::new),client:reqwest::Client::builder().connect_timeout(Duration::from_secs(10)).timeout(Duration::from_secs(300)).redirect(reqwest::redirect::Policy::none()).pool_max_idle_per_host(2).build()?,dummy_hash:Arc::new(dummy_hash),trust_proxy:setting("TRUST_PROXY_HEADERS","false")=="true"};
 let janitor=app.clone();
 tokio::spawn(async move{let mut tick=tokio::time::interval(Duration::from_secs(600));loop{tick.tick().await; if let Err(e)=auth::cleanup(&janitor).await{tracing::warn!(%e,"session cleanup failed");} if let Err(e)=saves::cleanup(&janitor).await{tracing::warn!(%e,"save cleanup failed");}}});
 let cors=CorsLayer::new().allow_origin(AllowOrigin::list(allowed)).allow_methods([Method::GET,Method::POST,Method::PUT,Method::DELETE,Method::OPTIONS]).allow_headers([axum::http::header::AUTHORIZATION,axum::http::header::CONTENT_TYPE,axum::http::header::CONTENT_LENGTH,axum::http::HeaderName::from_static("x-save-name")]).expose_headers([axum::http::header::CONTENT_LENGTH,axum::http::header::CONTENT_DISPOSITION]).max_age(Duration::from_secs(3600));
 let shutdown_state=app.clone();
 let routes=Router::new().route("/healthz",get(health)).route("/readyz",get(ready)).route("/api/capabilities",get(capabilities)).route("/api/gate",get(gate))
 .route("/api/account/register",post(auth::register)).route("/api/account/login",post(auth::login)).route("/api/account/me",get(auth::me).post(auth::me))
 .route("/api/account/update",post(auth::update)).route("/api/account/logout",post(auth::logout))
 .route("/api/p2p/has",get(signal::has_room)).route("/p2p",get(signal::upgrade))
 .route("/api/saves",get(saves::list).put(saves::upload).post(saves::list_post)).route("/api/saves/{id}",get(saves::download).delete(saves::remove))
 .route("/api/cloud",get(legacy_cloud).post(legacy_cloud)).route("/api/cloud/push",post(legacy_cloud))
 .layer(cors).with_state(app);
 let addr:SocketAddr=format!("0.0.0.0:{}",number("PORT",8080)).parse()?;
 let listener=TcpListener::bind(addr).await?; tracing::info!(%addr,"WebMC account and signaling service ready");
 axum::serve(listener,routes.into_make_service_with_connect_info::<SocketAddr>()).with_graceful_shutdown(shutdown(shutdown_state)).await?;
 pool.close().await; Ok(())
}
#[cfg(test)] mod tests{
 use super::*;
 #[test]fn limits_expire_and_bound(){let l=Limits{entries:Mutex::new(HashMap::new())};assert!(l.check("a".into(),1,Duration::from_secs(60)).is_ok());assert!(l.check("a".into(),1,Duration::from_secs(60)).is_err());assert!(l.check("a".into(),1,Duration::ZERO).is_ok());}
 #[test]fn reject_non_object_json(){assert!(parse(&Bytes::from_static(b"[]")).is_err());assert!(parse(&Bytes::from_static(b"{}" )).is_ok());}
}
