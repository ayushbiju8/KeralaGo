const {test}=require('node:test');
const assert=require('node:assert/strict');
const WebSocket=require('ws');
const {createTelemetryServer}=require('../src/server');

function connect(port,ticket) {
  return new Promise((resolve,reject)=>{
    const ws=new WebSocket('ws://127.0.0.1:'+port+'/socket.io/?EIO=4&transport=websocket');
    const queued=new Map(), listeners=new Map();
    const client={
      emit:(event,data)=>ws.send('42'+JSON.stringify([event,data])),
      wait:(name,ms=1500)=>new Promise((res,rej)=>{
        const pending=queued.get(name)||[];
        if(pending.length)return res(pending.shift());
        const entries=listeners.get(name)||[];
        const waiter={callback:value=>{clearTimeout(waiter.timer);res(value);}};
        waiter.timer=setTimeout(()=>{entries.splice(entries.indexOf(waiter),1);rej(new Error('missing '+name));},ms);
        entries.push(waiter);listeners.set(name,entries);
      }),
      close:()=>new Promise(r=>{if(ws.readyState===3)return r();ws.once('close',r);ws.close();}),
    };
    ws.on('message',raw=>{
      const data=raw.toString();
      if(data==='2')return ws.send('3');
      if(data.startsWith('0'))return ws.send('40'+JSON.stringify({ticket}));
      if(data.startsWith('44')){ws.close();reject(new Error('unauthorized'));return;}
      if(data.startsWith('40'))return resolve(client);
      if(data.startsWith('42')){
        const [name,value]=JSON.parse(data.slice(2));
        const entries=listeners.get(name)||[];
        if(entries.length)entries.shift().callback(value);
        else {const pending=queued.get(name)||[];pending.push(value);queued.set(name,pending);}
      }
    });
    ws.on('error',reject);
  });
}

test('authenticated relay prevents fake socket state, cross-ride and stale driver access',async t=>{
  let assigned='driver-a', status='ACCEPTED', unavailable=false;
  const revoked=new Set();
  const members={'ticket-c':'customer','ticket-a':'driver-a','ticket-b':'driver-b','ticket-other':'other'};
  const introspect=async(ticket,rideId)=>{
    if(unavailable)throw new Error('mock identity offline');
    if(revoked.has(ticket)||!members[ticket])return null;
    const userId=members[ticket];const role=userId.startsWith('driver')?'DRIVER':'USER';
    if(!rideId)return {userId,role,online:role==='DRIVER'};
    if(rideId!=='ride-1')return null;
    const member=userId==='customer'||userId===assigned;
    const knownOffer=userId.startsWith('driver');
    if(!member&&!knownOffer)return null;
    return {userId,role,online:role==='DRIVER',member,active:status==='ACCEPTED',
      status,driverId:assigned,knownOffer,offerAttempt:1,offer:status==='REQUESTED'&&userId==='driver-b',version:'v1'};
  };
  const {server,io,socketControl}=createTelemetryServer({secret:'synthetic-secret',introspect});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const port=server.address().port, root='http://127.0.0.1:'+port;
  t.after(async()=>{socketControl.stop();await new Promise(r=>io.close(r));});
  const post=(path,body,secret='synthetic-secret')=>fetch(root+path,{method:'POST',headers:{'Content-Type':'application/json','X-Telemetry-Secret':secret},body:JSON.stringify(body)});
  assert.equal((await fetch(root+'/health')).status,200);
  assert.equal((await post('/api/rides/dispatch',{rideId:'ride-1'},'bad')).status,403);
  assert.equal((await post('/api/rides/chat',{rideId:'ride-1'},'')).status,403);
  assert.equal((await post('/api/routes/calculate',{},'bad')).status,403);
  await assert.rejects(connect(port,'bad-ticket'),/unauthorized/);
  const cust=await connect(port,'ticket-c'),a=await connect(port,'ticket-a'),
    b=await connect(port,'ticket-b'),other=await connect(port,'ticket-other');
  try{
    cust.emit('ride:join',{rideId:'ride-1'});a.emit('ride:join',{rideId:'ride-1'});
    await cust.wait('ride:status_update');await a.wait('ride:status_update');
    other.emit('ride:join',{rideId:'ride-1',role:'driver'});b.emit('ride:join',{rideId:'ride-1',role:'customer'});
    await assert.rejects(other.wait('ride:status_update',150),/missing/);
    await assert.rejects(b.wait('ride:status_update',150),/missing/);
    other.emit('driver:ping',{driverId:'driver-a',rideId:'ride-1',latitude:10,longitude:76});
    other.emit('ride:send_chat',{rideId:'ride-1',message:{message:'fake'}});
    other.emit('driver:accept',{rideId:'ride-1',driverId:'other'});
    await assert.rejects(cust.wait('driver:location_update',150),/missing/);
    await assert.rejects(cust.wait('ride:chat_message',150),/missing/);
    await assert.rejects(cust.wait('ride:status_update',150),/missing/);
    const location={rideId:'ride-1',driverId:'driver-a',coordinate:{latitude:10.01,longitude:76},timestamp:Date.now()};
    assert.equal((await post('/api/rides/location',location)).status,200);
    assert.equal((await cust.wait('driver:location_update')).driverId,'driver-a');
    await a.wait('driver:location_update');
    assigned='driver-b';b.emit('ride:join',{rideId:'ride-1'});await b.wait('ride:status_update');
    const after={...location,driverId:'driver-b',timestamp:Date.now()};
    await post('/api/rides/location',after);
    assert.equal((await cust.wait('driver:location_update')).driverId,'driver-b');
    await b.wait('driver:location_update');
    await assert.rejects(a.wait('driver:location_update',150),/missing/);
    // Old assignment chat is denied after rematch; stale GPS denied too.
    await post('/api/rides/chat',{rideId:'ride-1',assignmentDriverId:'driver-a',message:{message:'old'}});
    await assert.rejects(b.wait('ride:chat_message',150),/missing/);
    await post('/api/rides/location',{...after,timestamp:Date.now()-30000});
    await assert.rejects(cust.wait('driver:location_update',150),/missing/);
    revoked.add('ticket-c');await post('/api/rides/location',after);
    await assert.rejects(cust.wait('driver:location_update',150),/missing/);
    status='REQUESTED';assigned=null;
    const payload={rideId:'ride-1',expiresAt:new Date(Date.now()+5000).toISOString(),driverIds:['driver-b'],eventId:'dispatch-1',attempt:1};
    unavailable=true;
    assert.equal((await post('/api/rides/dispatch',payload)).status,503);
    unavailable=false;
    const responses=await Promise.all([post('/api/rides/dispatch',payload),post('/api/rides/dispatch',payload)]);
    assert.ok(responses.every(r=>r.status===200));
    assert.equal((await b.wait('driver:ride_offer')).rideId,'ride-1');
    await post('/api/rides/dispatch',payload);await assert.rejects(b.wait('driver:ride_offer',150),/missing/);
    await post('/api/rides/dispatch',{rideId:'ride-1',expiresAt:payload.expiresAt});
    await assert.rejects(a.wait('driver:ride_offer',150),/missing/);
  }finally{await Promise.all([cust.close(),a.close(),b.close(),other.close()]);}
});

test('internal routes fail closed when shared secret or introspector missing',async t=>{
  const {server,io,socketControl}=createTelemetryServer({secret:'',introspect:async()=>null});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));const port=server.address().port;
  t.after(async()=>{socketControl.stop();await new Promise(r=>io.close(r));});
  assert.equal((await fetch('http://127.0.0.1:'+port+'/api/drivers/active')).status,403);
  await assert.rejects(connect(port,'anything'),/unauthorized/);
});
