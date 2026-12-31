/** Authenticated service-only relay. No ride state is accepted from sockets. */
require('dotenv').config();
const http = require('http');
const express = require('express');
const cors = require('cors');
const { Server } = require('socket.io');
const { calculateRoute } = require('./controllers/routeController');
const { initTelemetrySockets, constantTimeSecret } = require('./sockets/socketHandler');

function createTelemetryServer({secret=process.env.TELEMETRY_INTERNAL_SECRET,introspect}={}) {
  const app = express();
  const server = http.createServer(app);
  app.use(cors({origin:process.env.ALLOWED_ORIGIN||false}));
  app.use(express.json({limit:'64kb'}));
  const io = new Server(server,{
    cors:{origin:process.env.ALLOWED_ORIGIN||false,methods:['GET','POST']},
    transports:['websocket','polling'], maxHttpBufferSize:64*1024,
  });
  const socketControl = initTelemetrySockets(io, introspect ? {introspect} : {});
  const requireService = (req,res,next) => constantTimeSecret(req.get('X-Telemetry-Secret'),secret)
    ? next() : res.status(403).json({error:'Forbidden'});
  app.get('/health',(_req,res)=>res.json({status:'ok',service:'Tazki telemetry'}));
  app.use('/api',requireService);
  app.post('/api/routes/calculate',calculateRoute);
  // Legacy active-driver endpoint intentionally fails closed: authenticated customer discovery is via Django.
  app.get('/api/drivers/active',(_req,res)=>res.status(410).json({error:'Use authenticated Django discovery'}));

  const handled = new Map();
  const delivering = new Map();
  const maxEvents = 10000;
  function relay(endpoint, fn) {
    app.post(endpoint,async(req,res)=>{
      const body=req.body;
      if (!body || typeof body.rideId!=='string' || !body.rideId || body.rideId.length>40) {
        return res.status(400).json({error:'Invalid ride event'});
      }
      const key=typeof body.eventId==='string' ? body.eventId : null;
      if (key && handled.has(key)) return res.json({success:true,duplicate:true});
      try {
        if (key && delivering.has(key)) {
          await delivering.get(key);
          return res.json({success:true,duplicate:true});
        }
        const pending=fn(body);
        if(key)delivering.set(key,pending);
        try {
          const dispatchedTo=await pending;
          if(key){handled.set(key,Date.now());if(handled.size>maxEvents)handled.delete(handled.keys().next().value);}
          return res.json({success:true,dispatchedTo});
        } finally { if(key)delivering.delete(key); }
      } catch {
        return res.status(503).json({error:'Relay unavailable'});
      }
    });
  }
  relay('/api/rides/dispatch',socketControl.dispatch);
  relay('/api/rides/offers-closed',socketControl.closeOffers);
  relay('/api/rides/status-update',socketControl.status);
  relay('/api/rides/chat',socketControl.chat);
  relay('/api/rides/location',socketControl.location);
  return {app,server,io,socketControl};
}

if(require.main===module){
  const {server}=createTelemetryServer();
  server.listen(process.env.PORT||5001);
}
module.exports={createTelemetryServer};
