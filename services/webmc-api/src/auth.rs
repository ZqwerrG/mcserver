use crate::*;
use argon2::{Argon2, Algorithm, Version, Params, PasswordHasher, PasswordVerifier, password_hash::{SaltString, PasswordHash}};
use rand::{rngs::OsRng, RngCore};
use sha2::{Sha256, Digest};
use sqlx::Row;

#[derive(Clone)]
pub struct User {pub id:Uuid,pub username:String,pub settings:Value,pub room_key:String,pub session:Uuid}
impl User {
 pub fn name(&self)->String {self.settings.get("name").and_then(Value::as_str).unwrap_or(&self.username).to_string()}
 pub fn json(&self)->Value{
  let mut value=self.settings.clone(); if !value.is_object(){value=json!({});}
  let o=value.as_object_mut().unwrap();
  o.insert("id".into(),json!(self.id));o.insert("username".into(),json!(self.username));o.insert("name".into(),json!(self.name()));
  o.insert("roomKey".into(),json!(self.room_key));o.insert("super".into(),json!(false));o.insert("unlocks".into(),json!({"follow":true,"triple":true}));o.insert("owned".into(),json!([]));value
 }
}
pub fn hash_password(password:&str)->anyhow::Result<String>{
 let params=Params::new(19456,2,1,None).map_err(|_|anyhow::anyhow!("invalid Argon2 parameters"))?;
 let salt=SaltString::generate(&mut OsRng);
 Argon2::new(Algorithm::Argon2id,Version::V0x13,params).hash_password(password.as_bytes(),&salt).map(|h|h.to_string()).map_err(|_|anyhow::anyhow!("password hashing failed"))
}
pub fn valid_username(name:&str)->bool{(3..=32).contains(&name.len()) && name.bytes().all(|b|b.is_ascii_alphanumeric()||b==b'_')}
fn credentials(v:&Value)->ApiResult<(String,String)>{
 let name=text(v,"username").trim().to_string();let password=text(v,"password").to_string();
 if !valid_username(&name){return Err(bad("用户名须为 3～32 位字母、数字或下划线"));}
 if !(8..=128).contains(&password.len()){return Err(bad("密码须为 8～128 字节"));}Ok((name,password))
}
pub fn token(headers:&HeaderMap,v:&Value)->ApiResult<String>{
 let token=headers.get(axum::http::header::AUTHORIZATION).and_then(|h|h.to_str().ok()).and_then(|h|h.strip_prefix("Bearer ")).unwrap_or_else(||text(v,"_t"));
 if token.len()!=64||!token.bytes().all(|b|b.is_ascii_hexdigit()){return Err(ApiError(StatusCode::UNAUTHORIZED,"请先登录"));} Ok(token.to_string())
}
pub async fn authenticate(app:&App,headers:&HeaderMap,v:&Value)->ApiResult<User>{authenticate_token(app,&token(headers,v)?).await}
pub async fn authenticate_token(app:&App,token:&str)->ApiResult<User>{
 if token.len()!=64||!token.bytes().all(|b|b.is_ascii_hexdigit()){return Err(ApiError(StatusCode::UNAUTHORIZED,"登录已失效，请重新登录"));}
 let digest=Sha256::digest(token.as_bytes()).to_vec();
 let row=sqlx::query("SELECT a.id,a.username,a.settings,a.room_key,s.id AS session FROM accounts a JOIN account_sessions s ON s.account_id=a.id WHERE s.token_hash=$1 AND s.revoked_at IS NULL AND s.expires_at>NOW() AND a.is_active").bind(digest).fetch_optional(&app.pool).await?.ok_or(ApiError(StatusCode::UNAUTHORIZED,"登录已失效，请重新登录"))?;
 Ok(User{id:row.try_get("id")?,username:row.try_get("username")?,settings:row.try_get("settings")?,room_key:row.try_get("room_key")?,session:row.try_get("session")?})
}
async fn issue_session(app:&App,user:User)->ApiResult<Json<Value>>{
 let mut bytes=[0u8;32];OsRng.fill_bytes(&mut bytes);let token=hex::encode(bytes);
 let mut tx=app.pool.begin().await?;
 // Serialize session creation per account, keeping at most eight usable devices.
 sqlx::query("SELECT id FROM accounts WHERE id=$1 FOR UPDATE").bind(user.id).execute(&mut *tx).await?;
 sqlx::query("DELETE FROM account_sessions WHERE account_id=$1 AND (revoked_at IS NOT NULL OR expires_at<=NOW() OR id IN (SELECT id FROM account_sessions WHERE account_id=$1 ORDER BY created_at DESC OFFSET 7))").bind(user.id).execute(&mut *tx).await?;
 sqlx::query("INSERT INTO account_sessions(id,account_id,token_hash,expires_at) VALUES($1,$2,$3,NOW()+INTERVAL '30 days')").bind(Uuid::new_v4()).bind(user.id).bind(Sha256::digest(token.as_bytes()).to_vec()).execute(&mut *tx).await?;
 tx.commit().await?;
 Ok(Json(json!({"token":token,"account":user.json(),"expiresIn":2592000})))
}
pub async fn register(State(app):State<App>,ConnectInfo(peer):ConnectInfo<SocketAddr>,headers:HeaderMap,body:Bytes)->ApiResult<(StatusCode,Json<Value>)>{
 let v=parse(&body)?;let (name,password)=credentials(&v)?;
 app.limits.check(format!("register:{}",app.client_ip(peer,&headers)),3,Duration::from_secs(900))?;
 let slot=app.hash_slots.clone().try_acquire_owned().map_err(|_|ApiError(StatusCode::TOO_MANY_REQUESTS,"登录服务繁忙，请稍后重试"))?;
 let hash=tokio::task::spawn_blocking(move ||{let _slot=slot;hash_password(&password)}).await.map_err(|_|unavailable("密码服务暂时不可用"))?.map_err(|_|unavailable("密码服务暂时不可用"))?;
 let user=User{id:Uuid::new_v4(),username:name.clone(),settings:json!({}),room_key:Uuid::new_v4().simple().to_string(),session:Uuid::nil()};
 let result=sqlx::query("INSERT INTO accounts(id,username,username_normalized,password_hash,room_key) VALUES($1,$2,$3,$4,$5)").bind(user.id).bind(&name).bind(name.to_ascii_lowercase()).bind(hash).bind(&user.room_key).execute(&app.pool).await;
 if let Err(e)=result{if e.as_database_error().is_some_and(|e|e.is_unique_violation()){return Err(ApiError(StatusCode::CONFLICT,"此用户名已被注册"));}return Err(e.into());}
 Ok((StatusCode::CREATED,issue_session(&app,user).await?))
}
pub async fn login(State(app):State<App>,ConnectInfo(peer):ConnectInfo<SocketAddr>,headers:HeaderMap,body:Bytes)->ApiResult<Json<Value>>{
 let v=parse(&body)?;let(name,password)=credentials(&v)?;let norm=name.to_ascii_lowercase();
 app.limits.check(format!("login:{}",app.client_ip(peer,&headers)),30,Duration::from_secs(300))?;
 app.limits.check(format!("user:{norm}"),10,Duration::from_secs(300))?;
 let row=sqlx::query("SELECT id,username,password_hash,settings,room_key,is_active FROM accounts WHERE username_normalized=$1").bind(norm).fetch_optional(&app.pool).await?;
 let hash=row.as_ref().and_then(|r|r.try_get::<String,_>("password_hash").ok()).unwrap_or_else(||app.dummy_hash.as_ref().clone());
 let slot=app.hash_slots.clone().try_acquire_owned().map_err(|_|ApiError(StatusCode::TOO_MANY_REQUESTS,"登录服务繁忙，请稍后重试"))?;
 let valid=tokio::task::spawn_blocking(move||{let _slot=slot; PasswordHash::new(&hash).ok().is_some_and(|parsed|Argon2::default().verify_password(password.as_bytes(),&parsed).is_ok())}).await.map_err(|_|unavailable("密码服务暂时不可用"))?;
 let row=row.filter(|r|valid && r.try_get::<bool,_>("is_active").unwrap_or(false)).ok_or(ApiError(StatusCode::UNAUTHORIZED,"用户名或密码错误"))?;
 issue_session(&app,User{id:row.try_get("id")?,username:row.try_get("username")?,settings:row.try_get("settings")?,room_key:row.try_get("room_key")?,session:Uuid::nil()}).await
}
pub async fn me(State(app):State<App>,headers:HeaderMap,body:Bytes)->ApiResult<Json<Value>>{let v=parse(&body)?;Ok(Json(json!({"account":authenticate(&app,&headers,&v).await?.json()})))}
pub async fn update(State(app):State<App>,headers:HeaderMap,body:Bytes)->ApiResult<Json<Value>>{
 let v=parse(&body)?;let mut user=authenticate(&app,&headers,&v).await?;let mut changes=serde_json::Map::new();
 for k in ["name","skin","cape","cosmetics","settings"] {if let Some(value)=v.get(k){
  if k=="name"{let name=value.as_str().ok_or(bad("名称无效"))?.trim();if name.is_empty()||name.chars().count()>32||name.chars().any(char::is_control){return Err(bad("名称须为 1～32 个可显示字符"));}changes.insert(k.into(),json!(name));}
  else{changes.insert(k.into(),value.clone());}
 }}
 let row=sqlx::query("UPDATE accounts SET settings=settings || $2::jsonb,updated_at=NOW() WHERE id=$1 RETURNING settings").bind(user.id).bind(Value::Object(changes)).fetch_one(&app.pool).await?;user.settings=row.try_get("settings")?;
 Ok(Json(json!({"account":user.json()})))
}
pub async fn logout(State(app):State<App>,headers:HeaderMap,body:Bytes)->ApiResult<Json<Value>>{
 let v=parse(&body)?;let user=authenticate(&app,&headers,&v).await?;
 sqlx::query("DELETE FROM account_sessions WHERE id=$1").bind(user.session).execute(&app.pool).await?;Ok(Json(json!({"ok":true})))
}
pub async fn cleanup(app:&App)->Result<(),sqlx::Error>{
 sqlx::query("DELETE FROM account_sessions WHERE expires_at<NOW() OR revoked_at IS NOT NULL").execute(&app.pool).await?;
 sqlx::query("DELETE FROM game_rooms WHERE expires_at<NOW() OR closed_at IS NOT NULL").execute(&app.pool).await?;Ok(())
}
#[cfg(test)]mod tests{
 use super::*;
 #[test]fn password_is_salted_and_verified(){let a=hash_password("test_password").unwrap();let b=hash_password("test_password").unwrap();assert_ne!(a,b);let h=PasswordHash::new(&a).unwrap();assert!(Argon2::default().verify_password(b"test_password",&h).is_ok());assert!(Argon2::default().verify_password(b"wrong",&h).is_err());}
 #[test]fn username_rules(){assert!(valid_username("Test_123"));assert!(!valid_username("ab"));assert!(!valid_username("a b"));assert!(!valid_username("玩家"));}
 #[test]fn tokens_are_not_accepted_in_query(){let h=HeaderMap::new();assert!(token(&h,&json!({"token":"abc"})).is_err());}
}
