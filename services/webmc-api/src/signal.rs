use crate::*;
use axum::extract::{ws::{WebSocket, WebSocketUpgrade, Message}, Query};
use futures_util::{SinkExt, StreamExt};
use tokio::sync::mpsc;
use serde::Deserialize;

pub struct Room {id:Uuid, owner:Uuid, connection:Uuid, name:String, sender:mpsc::Sender<Value>, peers:HashMap<String,mpsc::Sender<Value>>}
impl Room {pub fn close(&self){let _=self.sender.try_send(json!({"t":"closed"}));for peer in self.peers.values(){let _=peer.try_send(json!({"t":"closed"}));}}}
enum Role {Host{code:String,connection:Uuid,id:Uuid},Guest{code:String,id:String}}
#[derive(Deserialize)]pub struct Has {code:String}
pub async fn has_room(State(app):State<App>,Query(q):Query<Has>)->Json<Value>{Json(json!({"has":app.rooms.read().await.contains_key(&q.code.to_ascii_uppercase())}))}
pub fn valid_code(code:&str)->bool{(6..=16).contains(&code.len())&&code.bytes().all(|b|b.is_ascii_alphanumeric())}
pub async fn upgrade(State(app):State<App>,ConnectInfo(peer):ConnectInfo<SocketAddr>,headers:HeaderMap,ws:WebSocketUpgrade)->ApiResult<Response>{
 if let Some(origin)=headers.get("origin").and_then(|h|h.to_str().ok()){
  let same=reqwest::Url::parse(origin).ok().and_then(|u|u.host_str().map(|h|format!("{}{}",h,u.port().map(|p|format!(":{p}")).unwrap_or_default()))).is_some_and(|h|headers.get("host").and_then(|h|h.to_str().ok())==Some(h.as_str()));
  if !same&&!app.origins.iter().any(|s|s==origin){return Err(ApiError(StatusCode::FORBIDDEN,"此网页来源未获授权"));}
 }
 app.limits.check(format!("ws:{}",app.client_ip(peer,&headers)),60,Duration::from_secs(60))?;
 let slot=app.socket_slots.clone().try_acquire_owned().map_err(|_|unavailable("联机连接已满"))?;
 Ok(ws.max_message_size(65536).max_frame_size(65536).on_upgrade(move|socket|async move{let _slot=slot;serve(app,socket).await;}).into_response())
}
async fn bind(app:&App,first:&Value,sender:mpsc::Sender<Value>,user:&auth::User)->ApiResult<(Role,Value)>{
 let code=text(first,"code").trim().to_ascii_uppercase();if !valid_code(&code){return Err(bad("邀请码须为 6～16 位字母或数字"));}
 if text(first,"t")=="host"{
  let id=Uuid::new_v4();let connection=Uuid::new_v4();
  {
   let mut rooms=app.rooms.write().await;
   if rooms.len()>=64{return Err(unavailable("房间数已满"));}
   if rooms.contains_key(&code){return Err(ApiError(StatusCode::CONFLICT,"邀请码已被占用"));}
   if rooms.values().any(|r|r.owner==user.id){return Err(ApiError(StatusCode::CONFLICT,"此账号已有本地房间"));}
   rooms.insert(code.clone(),Room{id,owner:user.id,connection,name:user.name(),sender,peers:HashMap::new()});
  }
  if let Err(e)=sqlx::query("INSERT INTO game_rooms(id,room_code,owner_account_id,expires_at) VALUES($1,$2,$3,NOW()+INTERVAL '24 hours') ON CONFLICT(room_code) DO UPDATE SET id=EXCLUDED.id,owner_account_id=EXCLUDED.owner_account_id,created_at=NOW(),expires_at=EXCLUDED.expires_at,closed_at=NULL").bind(id).bind(&code).bind(user.id).execute(&app.pool).await{app.rooms.write().await.remove(&code);return Err(e.into());}
  Ok((Role::Host{code,connection,id},json!({"t":"hosted","ice":app.ice})))
 }else if text(first,"t")=="join"{
  let mut rooms=app.rooms.write().await;let room=rooms.get_mut(&code).ok_or(ApiError(StatusCode::NOT_FOUND,"本地房间不存在或已关闭"))?;
  if room.peers.len()>=3{return Err(ApiError(StatusCode::CONFLICT,"本地房间已满（最多 4 人）"));}
  let id=Uuid::new_v4().simple().to_string();
  room.sender.try_send(json!({"t":"peer","id":id,"name":user.name()})).map_err(|_|unavailable("房主连接繁忙，请重试"))?;
  room.peers.insert(id.clone(),sender);Ok((Role::Guest{code,id},json!({"t":"joined","host":room.name,"ice":app.ice})))
 }else{Err(bad("第一条消息须为 host 或 join"))}
}
async fn relay(app:&App,role:&Role,message:Value)->ApiResult<()>{
 let t=text(&message,"t");
 let mut rooms=app.rooms.write().await;
 match role{
  Role::Host{code,connection,..}=>{
   let room=rooms.get_mut(code).filter(|r|r.connection==*connection).ok_or(bad("房间已关闭"))?;
   let id=if t=="leave"{text(&message,"id")}else{text(&message,"to")};
   if t=="signal"{let target=room.peers.get(id).ok_or(bad("玩家已离开"))?;target.try_send(json!({"t":"signal","data":message.get("data").cloned().unwrap_or(Value::Null)})).map_err(|_|unavailable("玩家连接过慢"))?;}
   else if t=="leave"{if let Some(peer)=room.peers.remove(id){let _=peer.try_send(json!({"t":"closed"}));}}
   else{return Err(bad("不支持的信令消息"));}
  }
  Role::Guest{code,id}=>{
   if t!="signal"{return Err(bad("不支持的信令消息"));}
   let room=rooms.get(code).filter(|r|r.peers.contains_key(id)).ok_or(bad("房间已关闭"))?;
   room.sender.try_send(json!({"t":"signal","from":id,"data":message.get("data").cloned().unwrap_or(Value::Null)})).map_err(|_|unavailable("房主连接过慢"))?;
  }
 }Ok(())
}
async fn cleanup(app:&App,role:&Role){
 let mut rooms=app.rooms.write().await;
 match role{
  Role::Host{code,connection,id}=>{
   if rooms.get(code).is_some_and(|r|r.connection==*connection){if let Some(room)=rooms.remove(code){for peer in room.peers.into_values(){let _=peer.try_send(json!({"t":"closed"}));}}}
   let id=*id;drop(rooms);let _=sqlx::query("UPDATE game_rooms SET closed_at=NOW() WHERE id=$1").bind(id).execute(&app.pool).await;
  }
  Role::Guest{code,id}=>{if let Some(room)=rooms.get_mut(code){if room.peers.remove(id).is_some(){let _=room.sender.try_send(json!({"t":"gone","id":id}));}}}
 }
}
async fn serve(app:App,mut socket:WebSocket){
 let first=match tokio::time::timeout(Duration::from_secs(10),socket.recv()).await{Ok(Some(Ok(Message::Text(t))))=>serde_json::from_str::<Value>(&t).ok(),_=>None};
 let Some(first)=first else{let _=socket.close().await;return;};
 let token=text(&first,"token").to_string();
 let user=match auth::authenticate_token(&app,&token).await{Ok(u)=>u,Err(e)=>{let _=socket.send(Message::Text(json!({"t":"error","reason":e.1}).to_string().into())).await;return;}};
 let (sender,mut receiver)=mpsc::channel(32);
 let (role,welcome)=match bind(&app,&first,sender,&user).await{Ok(b)=>b,Err(e)=>{let _=socket.send(Message::Text(json!({"t":"error","reason":e.1}).to_string().into())).await;return;}};
 let (mut sink,mut stream)=socket.split();
 if sink.send(Message::Text(welcome.to_string().into())).await.is_err(){cleanup(&app,&role).await;return;}
 let mut tick=tokio::time::interval(Duration::from_secs(20));tick.tick().await;
 let mut last=Instant::now();let mut checked=Instant::now();let mut window=Instant::now();let mut count=0;
 loop{
  tokio::select!{
   incoming=stream.next()=>{match incoming{
    Some(Ok(Message::Text(t)))=>{
     last=Instant::now();if window.elapsed()>Duration::from_secs(10){window=Instant::now();count=0;}count+=1;if count>120{break;}
     let Ok(value)=serde_json::from_str::<Value>(&t)else{break;};
     if let Err(e)=relay(&app,&role,value).await{if sink.send(Message::Text(json!({"t":"error","reason":e.1}).to_string().into())).await.is_err(){break;}}
    }
    Some(Ok(Message::Pong(_)))=>last=Instant::now(),
    Some(Ok(Message::Ping(p)))=>{last=Instant::now();if sink.send(Message::Pong(p)).await.is_err(){break;}},
    _=>break,
   }}
   outgoing=receiver.recv()=>{
    let Some(value)=outgoing else{break;};let closed=text(&value,"t")=="closed";
    if tokio::time::timeout(Duration::from_secs(5),sink.send(Message::Text(value.to_string().into()))).await.is_ok_and(|r|r.is_ok())==false{break;}if closed{break;}
   }
   _=tick.tick()=>{
    if last.elapsed()>Duration::from_secs(65){break;}
    if checked.elapsed()>Duration::from_secs(60){if auth::authenticate_token(&app,&token).await.is_err(){break;}checked=Instant::now();}
    if tokio::time::timeout(Duration::from_secs(5),sink.send(Message::Ping(Bytes::new()))).await.is_ok_and(|r|r.is_ok())==false{break;}
   }
  }
 }
 cleanup(&app,&role).await;let _=tokio::time::timeout(Duration::from_secs(2),sink.close()).await;
}
#[cfg(test)]mod tests{use super::*;#[test]fn code_validation(){assert!(valid_code("ABCD2345"));assert!(!valid_code("ab"));assert!(!valid_code("../../world"));}}

