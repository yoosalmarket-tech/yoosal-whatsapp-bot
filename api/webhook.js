const crypto=require('node:crypto');
const {step}=require('../bot.cjs');
const required=['META_APP_SECRET','META_VERIFY_TOKEN','META_ACCESS_TOKEN','META_PHONE_NUMBER_ID','META_GRAPH_VERSION','SUPABASE_URL','SUPABASE_SERVICE_ROLE_KEY'];
async function db(path,method='GET',data,prefer){
 const key=process.env.SUPABASE_SERVICE_ROLE_KEY;
 const r=await fetch(process.env.SUPABASE_URL.replace(/\/$/,'')+'/rest/v1/'+path,{method,headers:{apikey:key,Authorization:'Bearer '+key,'Content-Type':'application/json',...(prefer?{Prefer:prefer}:{})},...(data?{body:JSON.stringify(data)}:{}),signal:AbortSignal.timeout(8000)});
 if(!r.ok)throw Error('Database HTTP '+r.status);
 const raw=await r.text();return raw?JSON.parse(raw):null;
}
function mediaFields(m){
 const type=String(m.type||''); const media=['image','video','audio','document','sticker'].includes(type)?m[type]:null;
 if(media&&/^\d{1,40}$/.test(String(media.id||'')))return {media_type:type,media_id:String(media.id),media_name:String(media.filename||'').slice(0,180)||null};
 if(type==='contacts'||type==='contact'||Array.isArray(m.contacts)){
  const contacts=Array.isArray(m.contacts)?m.contacts:[m.contact].filter(Boolean);
  return {media_type:'contacts',contact_data:contacts.slice(0,20).map(x=>({name:String(x.name?.formatted_name||x.name?.first_name||x.name||'جهة اتصال').slice(0,180),phones:(Array.isArray(x.phones)?x.phones:[]).slice(0,10).map(p=>String(p.wa_id||p.phone||'').replace(/[^+0-9]/g,'').slice(0,22)).filter(Boolean)}))};
 }
 return {};
}
async function saveMedia(m,phone,direction){
 const data=mediaFields(m);if(!Object.keys(data).length)return;
 await db('yoosal_bot_history?event_id=eq.'+encodeURIComponent(m.id)+'&phone=eq.'+phone+'&direction=eq.'+direction,'PATCH',data,'return=minimal');
}
async function send(to,reply,outboxId){
 const base={messaging_product:'whatsapp',recipient_type:'individual',to,biz_opaque_callback_data:outboxId};
 let body={...base,type:'text',text:{body:reply.text}};
 if(reply.media){const {type,id,filename,voice}=reply.media;body={...base,type,[type]:{id,...(type==='document'&&filename?{filename}:{}),...(type==='audio'&&voice?{voice:true}:{}),...(['image','video','document'].includes(type)&&reply.text?{caption:reply.text}:{})}};}
 else if(reply.options.length){
  const text={text:reply.text};
  body={...base,type:'interactive',interactive:reply.options.length<=3?{type:'button',body:text,action:{buttons:reply.options.map(o=>({type:'reply',reply:{id:o.id,title:o.label.slice(0,20)}}))}}:{type:'list',body:text,action:{button:'اختر من القائمة',sections:[{title:'وكالة يوصل',rows:reply.options.map(o=>({id:o.id,title:o.label.slice(0,24)}))}]}}};
 }
 async function transmit(payload){
  const r=await fetch('https://graph.facebook.com/'+process.env.META_GRAPH_VERSION.trim()+'/'+process.env.META_PHONE_NUMBER_ID.trim()+'/messages',{method:'POST',headers:{Authorization:'Bearer '+process.env.META_ACCESS_TOKEN.trim(),'Content-Type':'application/json'},body:JSON.stringify(payload),signal:AbortSignal.timeout(8000)});
  if(r.ok){const data=await r.json();const metaId=data?.messages?.[0]?.id;if(!metaId)throw Error('Meta response missing message ID');console.info('Meta reply accepted; messageType='+payload.type);return {metaId};}
  const data=await r.json().catch(()=>null);
  const e=data?.error||{};
  const code=Number.isSafeInteger(e.code)?e.code:'unknown';
  const detail=String(e.error_data?.details||e.message||'');
  const field=['interactive.body.text','interactive.body','interactive.action','recipient_type','title','button','sections','rows'].find(x=>detail.toLowerCase().includes(x))||'unknown';
  console.warn('Meta rejected reply: HTTP '+r.status+' code='+code+' field='+field+' messageType='+payload.type);
  return {status:r.status,code};
 }
 let fallback=false,outcome=await transmit(body);
 if(!outcome.metaId&&body.type==='interactive'&&outcome.status===400&&[100,131009].includes(outcome.code)){
  fallback=true;console.info('Trying numbered text fallback');
  const numbered=reply.text+'\n\n'+reply.options.map((o,i)=>(i+1)+'. '+o.label).join('\n')+'\n\nاكتب رقم الخيار.';
  outcome=await transmit({...base,type:'text',text:{body:numbered}});
 }
 return {...outcome,fallback};
}
async function rawBody(req){
 if(Buffer.isBuffer(req.body))return req.body;
 if(typeof req.body==='string')return Buffer.from(req.body);
 const chunks=[];let n=0;
 for await(const c of req){n+=Buffer.byteLength(c);if(n>1000000)throw Error('Payload too large');chunks.push(Buffer.from(c));}
 return Buffer.concat(chunks);
}
function validSignature(raw,sig,secret){
 if(!/^sha256=[0-9a-f]{64}$/.test(sig))return false;
 const expected='sha256='+crypto.createHmac('sha256',secret).update(raw).digest('hex');
 return crypto.timingSafeEqual(Buffer.from(sig),Buffer.from(expected));
}
module.exports=async(req,res)=>{
 if(req.method==='GET'){
  if(!process.env.META_VERIFY_TOKEN)return res.status(503).send('Configuration required');
  const q=new URL(req.url,'https://example.invalid').searchParams;
  return q.get('hub.mode')==='subscribe'&&q.get('hub.verify_token')===process.env.META_VERIFY_TOKEN?res.status(200).send(q.get('hub.challenge')||''):res.status(403).send('Forbidden');
 }
 if(req.method!=='POST')return res.status(405).end();
 if(required.some(k=>!process.env[k])){console.error('Webhook configuration missing');return res.status(503).send('Configuration required');}
 try{
  const raw=await rawBody(req);
  if(!validSignature(raw,String(req.headers['x-hub-signature-256']||''),process.env.META_APP_SECRET))return res.status(401).end();
  const body=JSON.parse(raw.toString());
  for(const entry of body.entry||[])for(const change of entry.changes||[]){
   const v=change.value||{};if(String(v.metadata?.phone_number_id)!==process.env.META_PHONE_NUMBER_ID){console.info('Webhook event ignored: nonmatching phone number ID');continue;}
   for(const st of v.statuses||[]){
    if(!['sent','delivered','read','failed'].includes(st.status)||typeof st.id!=='string')continue;
    const id=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(st.biz_opaque_callback_data||'')?st.biz_opaque_callback_data:null;
    const code=Number.isSafeInteger(st.errors?.[0]?.code)?String(st.errors[0].code):null;
    await db('rpc/yoosal_bot_delivery','POST',{p_id:id,p_meta:st.id,p_status:st.status,p_code:code});
   }
   // Meta coexistence uses value.message_echoes; retain legacy envelope compatibility.
   const echoed=change.field==='smb_message_echoes'?[v.message_echoes,v.messages,v.smb_message_echoes].find(Array.isArray)||[]:[];
   if(change.field==='smb_message_echoes')console.info('Manual WhatsApp echo event received; count='+echoed.length);
   for(const echo of echoed){
    const recipient=String(echo.to||echo.recipient_id||'').replace(/^\+/,'');
    if(!/^\d{6,20}$/.test(recipient))continue;
    const type=String(echo.type||'');
    const edit=echo.edit||echo.edited_message||echo.protocol?.edited_message;
    if(edit){
     const target=edit.message_id||edit.id||echo.context?.id||echo.protocol?.key?.id;
     const text=edit.text?.body||edit.message?.text?.body||echo.text?.body;
     if(typeof target==='string'&&target.length<250&&typeof text==='string')await db('yoosal_bot_history?event_id=eq.'+encodeURIComponent(target)+'&direction=eq.out&phone=eq.'+recipient,'PATCH',{body:text.slice(0,4096),edited_at:new Date().toISOString()},'return=minimal');
     continue;
    }
    if(type==='reaction'||echo.reaction){
     const reaction=echo.reaction||{};
     if(typeof echo.id==='string'&&typeof reaction.emoji==='string'&&reaction.emoji)await db('yoosal_bot_history?on_conflict=event_id,direction','POST',{event_id:echo.id,phone:recipient,direction:'out',body:reaction.emoji.slice(0,32),message_type:'human',media_type:'reaction',reply_to:typeof reaction.message_id==='string'?reaction.message_id.slice(0,250):null},'resolution=ignore-duplicates,return=minimal');
     continue;
    }
    const labels={image:'صورة',video:'فيديو',audio:'رسالة صوتية',document:'مستند',sticker:'ملصق',location:'موقع',contacts:'جهة اتصال',contact:'جهة اتصال'};
    const text=echo.text?.body||echo.image?.caption||echo.video?.caption||echo.document?.caption;
    if(!text&&!labels[type]&&!Array.isArray(echo.contacts))continue;
    if(typeof echo.id==='string'&&echo.id.length<250){
     const existing=await db('yoosal_bot_outbox?meta_id=eq.'+encodeURIComponent(echo.id)+'&select=id&limit=1');
     if(existing?.length)continue;
     await db('rpc/yoosal_bot_set_mode','POST',{p_phone:recipient,p_mode:'human',p_reason:'manual_whatsapp_reply',p_actor:'whatsapp_business_app'});
     await db('yoosal_bot_history?on_conflict=event_id,direction','POST',{event_id:echo.id,phone:recipient,direction:'out',body:String(text||'['+(labels[type]||'جهة اتصال')+']').slice(0,4096),message_type:'human',media_type:labels[type]?type:null,...mediaFields(echo)},'resolution=ignore-duplicates,return=minimal');
    }
    console.info('Manual WhatsApp message detected; chat paused');
   }
   if(change.field==='smb_message_echoes')continue;
   for(const m of v.messages||[]){
    if(!m.id||!/^\d{6,20}$/.test(m.from||''))continue;
    const ts=Number(m.timestamp);
    if(!Number.isSafeInteger(ts)||ts<=0)continue;
    const phone=m.from,token=crypto.randomUUID(),claim={p_phone:phone,p_id:m.id,p_ts:ts,p_token:token};
    const profile=v.contacts?.find(x=>x.wa_id===phone)?.profile?.name;
    if(typeof profile==='string'&&profile.trim())await db('yoosal_bot_contacts?on_conflict=phone','POST',{phone,profile_name:profile.trim().slice(0,150)},'resolution=merge-duplicates,return=minimal').catch(()=>{});
    if(m.type==='reaction'){
     if(m.reaction?.emoji)await db('yoosal_bot_history?on_conflict=event_id,direction','POST',{event_id:m.id,phone,direction:'in',body:String(m.reaction.emoji).slice(0,32),message_type:'reaction',media_type:'reaction',reply_to:typeof m.reaction.message_id==='string'?m.reaction.message_id.slice(0,250):null},'resolution=ignore-duplicates,return=minimal');
     continue;
    }
    const started=Date.now(),context=await db('rpc/yoosal_bot_claim_context','POST',claim),status=context.status;
    const claimMs=Date.now()-started;
    if(status==='duplicate'){console.info('Duplicate or stale inbound event ignored');continue;}
    if(status==='busy')throw Error('Conversation busy; retry');
    if(status!=='claimed')throw Error('Unexpected event claim result');
    let prepared=false;
    try{
     const state=context.state||{};
     const inBody=String(m.interactive?.button_reply?.title||m.interactive?.list_reply?.title||m.text?.body||m.image?.caption||m.video?.caption||m.document?.caption||({image:'[صورة]',video:'[فيديو]',audio:'[رسالة صوتية]',document:'[مستند]',sticker:'[ملصق]',location:'[موقع]'}[m.type])||'[وسائط غير نصية]').slice(0,4096);
     if(context.mode==='human'){
      const recorded=await db('rpc/yoosal_bot_human_inbound','POST',{...claim,p_in:inBody,p_type:String(m.type||'text').slice(0,30)});
      if(!recorded)throw Error('Human inbound not recorded');
      await saveMedia(m,phone,'in').catch(()=>console.warn('Media metadata update failed'));
      continue;
     }
     const chosen=m.interactive?.button_reply?.id||m.interactive?.list_reply?.id;
     let input=chosen||m.text?.body||'';
     const numeric=String(input).trim().replace(/[٠-٩]/g,c=>String(c.charCodeAt(0)-1632));
     // Survey choices carry a unique reactivation ID; plain digits work only while awaiting that survey.
     const ratingChoice=typeof chosen==='string'?chosen.match(/^rating:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):([1-5])$/i):null;
     const typedRating=!chosen&&state.stage==='rating'&&/^[1-5]$/.test(numeric);
     if(ratingChoice||typedRating){
      const ack='شكراً على تقييمك 💛 رأيك بساعدنا نطوّر خدمتنا.';
      const recorded=await db('rpc/yoosal_bot_record_rating','POST',{...claim,p_survey:ratingChoice?ratingChoice[1]:null,p_rating:Number(ratingChoice?ratingChoice[2]:numeric),p_in:inBody,p_type:String(m.type||'text').slice(0,30),p_ack:ack});
      if(recorded?.outbox_id){
       prepared=true;
       const id=recorded.outbox_id,report=(status,metaId,code)=>db('rpc/yoosal_bot_delivery','POST',{p_id:id,p_meta:metaId||null,p_status:status,p_code:code||null});
       if(!await db('rpc/yoosal_bot_can_dispatch','POST',{p_phone:phone,p_id:id}))continue;
       let outcome;
       try{outcome=await send(phone,{text:ack,options:[]},id);}
       catch(e){await report('uncertain',null,'rating_ack_uncertain');continue;}
       await report(outcome.metaId?'accepted':outcome.status>=400&&outcome.status<500&&outcome.status!==408?'failed':'uncertain',outcome.metaId,outcome.metaId?null:String(outcome.code||'unknown'));
       continue;
      }
      if(ratingChoice){await db('rpc/yoosal_bot_finish','POST',{...claim,p_state:state});continue;}
     }
     const numericChoice=!chosen&&state.numberedFallback&&/^(?:[1-9]|10)$/.test(numeric)&&state.lastOptions?.[Number(numeric)-1];
     if(numericChoice)input=state.lastOptions[Number(numeric)-1];
     if(chosen&&state.stage!=='expired'&&!(state.expiresAt&&ts>=state.expiresAt)&&!state.lastOptions?.includes(chosen)){console.info('Stale menu selection ignored');await db('rpc/yoosal_bot_finish','POST',{...claim,p_state:state});continue;}
     const supported=Boolean(chosen)||typeof m.text?.body==='string';
     const result=step(state,input,{now:ts,choice:Boolean(chosen||numericChoice),unsupported:!supported,config:context.config});
     result.state.lastOptions=result.reply.options.map(o=>o.id);
     result.state.numberedFallback=false;
     if(!['done','human'].includes(result.state.stage))result.state.expiresAt=Math.floor(Date.now()/1000)+300;else delete result.state.expiresAt;
     const outboxId=await db('rpc/yoosal_bot_prepare','POST',{...claim,p_state:result.state,p_reply:result.reply,p_in:inBody,p_type:String(m.type||'text').slice(0,30),p_lead:result.lead||null});
     await saveMedia(m,phone,'in').catch(()=>console.warn('Media metadata update failed'));
     if(!outboxId){console.info('Auto dispatch suppressed by takeover');continue;}
     prepared=true;
     const prepareMs=Date.now()-started-claimMs;
     const report=(status,metaId,code)=>db('rpc/yoosal_bot_delivery','POST',{p_id:outboxId,p_meta:metaId||null,p_status:status,p_code:code||null});
     let outcome;
     const allowed=await db('rpc/yoosal_bot_can_dispatch','POST',{p_phone:phone,p_id:outboxId});
     if(!allowed){console.info('Auto send cancelled after takeover');continue;}
     try{outcome=await send(phone,result.reply,outboxId);}
     catch(e){console.error('Meta dispatch outcome uncertain');await report('uncertain',null,'network_or_response');continue;}
     if(!outcome.metaId){
      const status=outcome.status>=400&&outcome.status<500&&outcome.status!==408?'failed':'uncertain';
      await report(status,null,String(outcome.code||'unknown'));
      continue;
     }
     const totalMs=Date.now()-started;
     console.info('Bot reply latency ms='+totalMs+' claim_ms='+claimMs+' prepare_ms='+prepareMs+' meta_ms='+(totalMs-claimMs-prepareMs));
     await report('accepted',outcome.metaId,null);
     if(outcome.fallback){
      const latest=await db('yoosal_bot_sessions?phone=eq.'+phone+'&last_message_id=eq.'+encodeURIComponent(m.id)+'&select=state');
      if(latest[0])await db('yoosal_bot_sessions?phone=eq.'+phone+'&last_message_id=eq.'+encodeURIComponent(m.id),'PATCH',{state:{...latest[0].state,numberedFallback:true}},'return=minimal');
     }
    }catch(e){
     if(!prepared)await db('yoosal_bot_events?claim_token=eq.'+token+'&processed=eq.false','DELETE',null,'return=minimal').catch(()=>{});
     throw e;
    }
   }
  }
  return res.status(200).send('OK');
 }catch(e){console.error('Webhook failed:',e.message);await db('yoosal_bot_alerts','POST',{kind:'webhook',code:'runtime_error'},'return=minimal').catch(()=>{});return res.status(500).send('Retry');}
};
module.exports.config={api:{bodyParser:false}};
module.exports.validSignature=validSignature;
module.exports.db=db;
module.exports.send=send;
module.exports.mediaFields=mediaFields;