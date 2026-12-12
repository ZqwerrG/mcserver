use crate::*;
use axum::{body::Body,extract::{Path,Query}};
use futures_util::{StreamExt,TryStreamExt};
use serde::Deserialize;
use sha2::{Sha256,Digest};
use sqlx::Row;
use std::collections::HashSet;

pub const MAX_UPLOAD:u64=128*1024*1024;
const ACCOUNT_QUOTA:i64=512*1024*1024;
pub struct WebDav {base:reqwest::Url,username:String,password:String}
impl WebDav{
 pub fn from_env()->anyhow::Result<Option<Self>>{
  let base=setting("WEBDAV_URL","");let username=setting("WEBDAV_USERNAME","");let password=setting("WEBDAV_PASSWORD","");
  if base.is_empty()&&username.is_empty()&&password.is_empty(){return Ok(None);}
  anyhow::ensure!(!base.is_empty()&&!username.is_empty()&&!password.is_empty(),"all WebDAV settings must be provided together");
  let mut url=reqwest::Url::parse(&base).map_err(|_|anyhow::anyhow!("invalid WebDAV URL"))?;
  anyhow::ensure!(url.scheme()=="https"||(url.scheme()=="http"&&setting("WEBDAV_ALLOW_HTTP","false")=="true"),"WebDAV requires HTTPS");
  anyhow::ensure!(url.username().is_empty()&&url.password().is_none()&&url.query().is_none()&&url.fragment().is_none(),"WebDAV URL must not contain credentials, query or fragment");
  if !url.path().ends_with('/'){let path=format!("{}/",url.path());url.set_path(&path);}
  Ok(Some(Self{base:url,username,password}))
 }
 fn request(&self,app:&App,method:reqwest::Method,path:&str)->ApiResult<reqwest::RequestBuilder>{
  if path.is_empty()||!path.bytes().all(|b|b.is_ascii_alphanumeric()||b==b'-'||b==b'_'||b==b'.'){return Err(unavailable("存档路径无效"));}
  let url=self.base.join(path).map_err(|_|unavailable("存储路径无效"))?;
  Ok(app.client.request(method,url).basic_auth(&self.username,Some(&self.password)))
 }
}
fn configured(app:&App)->ApiResult<&WebDav>{app.webdav.as_deref().ok_or(unavailable("尚未配置 WebDAV，云存档暂不可用"))}
async fn list_inner(app:&App,user:auth::User)->ApiResult<Json<Value>>{
 configured(app)?;
 let rows=sqlx::query("SELECT id,display_name,size_bytes,sha256,EXTRACT(EPOCH FROM created_at)::bigint AS created FROM world_saves WHERE account_id=$1 AND state='ready' AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 64").bind(user.id).fetch_all(&app.pool).await?;
 let mut items=Vec::new();for row in rows{items.push(json!({"id":row.try_get::<Uuid,_>("id")?,"name":row.try_get::<String,_>("display_name")?,"bytes":row.try_get::<i64,_>("size_bytes")?,"sha256":row.try_get::<String,_>("sha256")?,"createdAt":row.try_get::<i64,_>("created")?}));}
 Ok(Json(json!({"saves":items,"quotaBytes":ACCOUNT_QUOTA,"maxUploadBytes":MAX_UPLOAD})))
}
pub async fn list(State(app):State<App>,headers:HeaderMap)->ApiResult<Json<Value>>{let user=auth::authenticate(&app,&headers,&json!({})).await?;list_inner(&app,user).await}
pub async fn list_post(State(app):State<App>,headers:HeaderMap,body:Bytes)->ApiResult<Json<Value>>{let v=parse(&body)?;let user=auth::authenticate(&app,&headers,&v).await?;list_inner(&app,user).await}
#[derive(Deserialize)]pub struct SaveName{name:Option<String>}
struct ActiveUpload{account:Uuid,active:Arc<Mutex<HashSet<Uuid>>>}
impl Drop for ActiveUpload{fn drop(&mut self){self.active.lock().unwrap_or_else(|e|e.into_inner()).remove(&self.account);}}
fn claim_upload(app:&App,id:Uuid)->ApiResult<ActiveUpload>{let mut active=app.active_uploads.lock().unwrap_or_else(|e|e.into_inner());if !active.insert(id){return Err(ApiError(StatusCode::CONFLICT,"此账号已有存档正在上传"));}Ok(ActiveUpload{account:id,active:app.active_uploads.clone()})}
async fn erase(app:&App,path:&str)->ApiResult<()>{
 let response=configured(app)?.request(app,reqwest::Method::DELETE,path)?.send().await.map_err(|_|unavailable("WebDAV 暂时不可用"))?;
 if response.status().is_success()||response.status()==reqwest::StatusCode::NOT_FOUND{Ok(())}else{Err(unavailable("WebDAV 删除失败，请稍后重试"))}
}
pub async fn upload(State(app):State<App>,headers:HeaderMap,Query(q):Query<SaveName>,body:Body)->ApiResult<(StatusCode,Json<Value>)>{
 let user=auth::authenticate(&app,&headers,&json!({})).await?;let webdav=configured(&app)?;
 let length=headers.get(axum::http::header::CONTENT_LENGTH).and_then(|h|h.to_str().ok()).and_then(|h|h.parse::<u64>().ok()).ok_or(ApiError(StatusCode::LENGTH_REQUIRED,"上传须提供 Content-Length"))?;
 if length==0{return Err(bad("存档为空"));}if length>MAX_UPLOAD{return Err(ApiError(StatusCode::PAYLOAD_TOO_LARGE,"单个存档不得超过 128 MiB"));}
 let name=q.name.unwrap_or_else(||"World".into()).trim().to_string();if name.is_empty()||name.chars().count()>64||name.chars().any(char::is_control){return Err(bad("存档名须为 1～64 个可显示字符"));}
 app.limits.check(format!("upload:{}",user.id),30,Duration::from_secs(3600))?;
 let _slot=app.upload_slots.clone().try_acquire_owned().map_err(|_|ApiError(StatusCode::TOO_MANY_REQUESTS,"存档服务繁忙，请稍后重试"))?;
 let _active=claim_upload(&app,user.id)?;
 let id=Uuid::new_v4();let path=format!("{}_{}.omcw",user.id.simple(),id.simple());
 let mut tx=app.pool.begin().await?;
 sqlx::query("SELECT id FROM accounts WHERE id=$1 FOR UPDATE").bind(user.id).execute(&mut *tx).await?;
 let used:(i64,i64)=sqlx::query_as("SELECT COUNT(*),COALESCE(SUM(size_bytes),0)::bigint FROM world_saves WHERE account_id=$1").bind(user.id).fetch_one(&mut *tx).await?;
 if used.0>=64||used.1+length as i64>ACCOUNT_QUOTA{return Err(ApiError(StatusCode::CONFLICT,"云存档数量或容量已达上限"));}
 sqlx::query("INSERT INTO world_saves(id,account_id,display_name,webdav_path,size_bytes,sha256,state) VALUES($1,$2,$3,$4,$5,$6,'pending')").bind(id).bind(user.id).bind(&name).bind(&path).bind(length as i64).bind("0".repeat(64)).execute(&mut *tx).await?;tx.commit().await?;
 let progress=Arc::new(Mutex::new((0u64,Sha256::new())));let result=progress.clone();
 let stream=async_stream::try_stream!{
  let mut incoming=body.into_data_stream();
  while let Some(chunk)=incoming.next().await{
   let chunk=chunk.map_err(std::io::Error::other)?;
   {let mut p=progress.lock().unwrap_or_else(|e|e.into_inner());p.0=p.0.saturating_add(chunk.len() as u64);p.1.update(&chunk);}
   if result_count(&progress)>length||result_count(&progress)>MAX_UPLOAD{Err(std::io::Error::other("upload too large"))?;}
   yield chunk;
  }
  if result_count(&progress)!=length{Err(std::io::Error::other("incomplete upload"))?;}
 };
 // No archive is buffered on this server: reqwest consumes each incoming chunk with backpressure.
 let sent=webdav.request(&app,reqwest::Method::PUT,&path)?.header(axum::http::header::CONTENT_LENGTH,length).header(axum::http::header::CONTENT_TYPE,"application/octet-stream").body(reqwest::Body::wrap_stream(stream)).send().await;
 let complete=sent.as_ref().is_ok_and(|r|r.status().is_success())&&result_count(&result)==length;
 if !complete{
  if erase(&app,&path).await.is_ok(){let _=sqlx::query("DELETE FROM world_saves WHERE id=$1 AND state='pending'").bind(id).execute(&app.pool).await;}
  return Err(unavailable("存档未完整写入 WebDAV，请重试"));
 }
 let checksum={let p=result.lock().unwrap_or_else(|e|e.into_inner());hex::encode(p.1.clone().finalize())};
 sqlx::query("UPDATE world_saves SET state='ready',sha256=$2 WHERE id=$1").bind(id).bind(&checksum).execute(&app.pool).await?;
 Ok((StatusCode::CREATED,Json(json!({"id":id,"name":name,"bytes":length,"sha256":checksum}))))
}
fn result_count(result:&Arc<Mutex<(u64,Sha256)>>)->u64{result.lock().unwrap_or_else(|e|e.into_inner()).0}
async fn owned(app:&App,user:&auth::User,id:Uuid)->ApiResult<(String,String,i64)>{
 let row=sqlx::query("SELECT webdav_path,sha256,size_bytes FROM world_saves WHERE id=$1 AND account_id=$2 AND state='ready' AND deleted_at IS NULL").bind(id).bind(user.id).fetch_optional(&app.pool).await?.ok_or(ApiError(StatusCode::NOT_FOUND,"存档不存在"))?;
 Ok((row.try_get("webdav_path")?,row.try_get("sha256")?,row.try_get("size_bytes")?))
}
pub async fn download(State(app):State<App>,headers:HeaderMap,Path(id):Path<Uuid>)->ApiResult<Response>{
 let user=auth::authenticate(&app,&headers,&json!({})).await?;let webdav=configured(&app)?;let(path,_,length)=owned(&app,&user,id).await?;
 let slot=app.upload_slots.clone().try_acquire_owned().map_err(|_|ApiError(StatusCode::TOO_MANY_REQUESTS,"存档服务繁忙，请稍后重试"))?;
 let response=webdav.request(&app,reqwest::Method::GET,&path)?.send().await.map_err(|_|unavailable("WebDAV 暂时不可用"))?;
 if !response.status().is_success(){return Err(unavailable("无法从 WebDAV 读取存档"));}
 if response.content_length().is_some_and(|n|n!=length as u64){return Err(unavailable("WebDAV 存档大小与元数据不符"));}
 let stream=async_stream::try_stream!{let _slot=slot;let mut input=response.bytes_stream();while let Some(chunk)=input.try_next().await.map_err(std::io::Error::other)?{yield chunk;}};
 let body=Body::from_stream(stream);
 let mut response=Response::new(body);
 response.headers_mut().insert(axum::http::header::CONTENT_TYPE,HeaderValue::from_static("application/octet-stream"));
 response.headers_mut().insert(axum::http::header::CACHE_CONTROL,HeaderValue::from_static("private, no-store"));
 response.headers_mut().insert(axum::http::header::CONTENT_DISPOSITION,HeaderValue::from_str(&format!("attachment; filename=\"{id}.omcw\"")).map_err(|_|bad("存档标识无效"))?);
 response.headers_mut().insert(axum::http::header::CONTENT_LENGTH,HeaderValue::from_str(&length.to_string()).map_err(|_|bad("存档大小无效"))?);Ok(response)
}
pub async fn remove(State(app):State<App>,headers:HeaderMap,Path(id):Path<Uuid>)->ApiResult<Json<Value>>{
 let user=auth::authenticate(&app,&headers,&json!({})).await?;configured(&app)?;let(path,_,_)=owned(&app,&user,id).await?;
 sqlx::query("UPDATE world_saves SET state='deleting',deleted_at=NOW() WHERE id=$1 AND account_id=$2").bind(id).bind(user.id).execute(&app.pool).await?;
 erase(&app,&path).await?;sqlx::query("DELETE FROM world_saves WHERE id=$1 AND account_id=$2").bind(id).bind(user.id).execute(&app.pool).await?;Ok(Json(json!({"ok":true})))
}
pub async fn cleanup(app:&App)->anyhow::Result<()>{
 if app.webdav.is_none(){return Ok(());}
 let rows=sqlx::query("SELECT id,webdav_path FROM world_saves WHERE state='deleting' OR (state='pending' AND created_at<NOW()-INTERVAL '15 minutes') ORDER BY created_at LIMIT 8").fetch_all(&app.pool).await?;
 for row in rows{let id:Uuid=row.try_get("id")?;let path:String=row.try_get("webdav_path")?;if erase(app,&path).await.is_ok(){sqlx::query("DELETE FROM world_saves WHERE id=$1").bind(id).execute(&app.pool).await?;}}
 Ok(())
}
