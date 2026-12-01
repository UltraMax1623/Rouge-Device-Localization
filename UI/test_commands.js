const assert=require("node:assert/strict");
const {spawn}=require("node:child_process");
const path=require("node:path");
const fs=require("node:fs"),os=require("node:os");
const {WebSocket}=require("ws");
const {parseCommand,parseControl}=require("./commands");
assert.equal(parseCommand("sniff 11:22:33:44:55:66").params.mac,"112233445566");
assert.equal(parseCommand('diagnose 2 3').params.distance,3);
assert.throws(()=>parseCommand('sniff xyz'));
assert.deepEqual(parseCommand("set_an -61.5 2.25"), {command:"set_an", params:{A:-61.5, n:2.25}});
assert.throws(()=>parseCommand("set_an -61.5"));
assert.throws(()=>parseCommand('{"command":"set_an","params":{"A":-61.5,"n":7}}',true));
const manualLayout = {mode:"manual",lengths:[3,2,3,2,Math.hypot(3,2)]};
assert.deepEqual(parseCommand(JSON.stringify({command:"conf",params:{layout:manualLayout}}),true).params.layout,manualLayout);
assert.throws(()=>parseCommand('{"command":"conf","params":{"layout":{"mode":"manual","lengths":[3,2,3,2]}}}',true));
assert.throws(()=>parseCommand('{"command":"conf","params":{"layout":{"mode":"square","side":0}}}',true));
assert.throws(()=>parseCommand('{"command":"calibrate","params":{"board":0}}',true));
assert.throws(()=>parseControl('{"commandId":"old","action":"cancel"}',"new","conf"));
function inbox(socket) {
  const messages=[],waiting=[];
  socket.on("message",raw=>{const value=JSON.parse(raw.toString());const index=waiting.findIndex(entry=>entry.predicate(value));
    if(index>=0){const entry=waiting.splice(index,1)[0];clearTimeout(entry.timer);entry.resolve(value);}else messages.push(value);});
  return predicate=>new Promise((resolve,reject)=>{const index=messages.findIndex(predicate);
    if(index>=0)return resolve(messages.splice(index,1)[0]);
    const entry={predicate,resolve};entry.timer=setTimeout(()=>reject(new Error("Message timeout")),8000);waiting.push(entry);
  });
}
async function connect(url, state = {}) {
  const socket=new WebSocket(url);const next=inbox(socket);
  await new Promise((resolve,reject)=>{socket.once("open",resolve);socket.once("error",reject);});
  if (url.includes("role=device")) { socket.send(JSON.stringify({type:"command_state",commandId:"",pendingEvents:false,...state})); await next(value=>value.type==="state_ack"); }
  return {socket,next};
}
(async()=>{
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),"rouge-command-test-"));
 const server=spawn(process.execPath,[path.join(__dirname,"server.js")],{env:{...process.env,PORT:"0",COLLECTION_DATA_DIR:directory}});
 const sockets=[];
 try{
  const port=await new Promise((resolve,reject)=>{let out="";server.stdout.on("data",chunk=>{out+=chunk;const match=out.match(/Backend running on port (\d+)/);if(match)resolve(match[1]);});server.once("error",reject);});
  const base=`http://127.0.0.1:${port}`;
  const expectedBuild=require("node:crypto").createHash("sha256")
    .update(fs.readFileSync(path.join(__dirname,"server.js"))).digest("hex");
  const health=await fetch(base+"/api/health");
  assert.equal(health.headers.get("x-rdl-server-build"),expectedBuild);
  const deviceUrl=`ws://127.0.0.1:${port}/ws?role=device`;
  let device=await connect(deviceUrl);sockets.push(device.socket);
  const ui=await connect(`ws://127.0.0.1:${port}/ws?role=ui`);sockets.push(ui.socket);
  let sequence=1;
  for(const command of ["conf","sniff","status","calibrate","diagnose","set_an"]){
   const params=command==="sniff"?{mac:"11:22:33:44:55:66"}:command==="conf"?{layout:{mode:"square",side:1}}:command==="status"?{}:command==="set_an"?{A:-61.5,n:2.25}:{board:2,distance:2};
   const response=await fetch(base+"/api/command",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({command,params})});
   assert.equal(response.status,202);const accepted=await response.json();
   const request=await device.next(value=>value.type==="command");assert.equal(request.command,command);
   if (command === "conf") assert.deepEqual(request.params.layout,params.layout);
   if (command === "set_an") assert.deepEqual(request.params,params);
   const emit=event=>device.socket.send(JSON.stringify({type:"command_event",commandId:accepted.commandId,command,sequence:sequence++,...event}));
   emit({phase:"start",boards:2});
   assert.equal((await ui.next(value=>value.type==="command_event"&&value.phase==="start"&&value.commandId===accepted.commandId)).command,command);
   if(["calibrate","diagnose","sniff"].includes(command)){
    const action=command==="sniff"?"cancel":"next";
    const control=await fetch(base+"/api/control",{method:"POST",body:JSON.stringify({commandId:accepted.commandId,action})});assert.equal(control.status,202);
    const received=await device.next(value=>value.type==="command_control");assert.equal(received.action,action);
    device.socket.send(JSON.stringify({type:"control_ack",commandId:accepted.commandId,controlId:received.controlId,accepted:true,message:"Action accepted"}));
    assert.equal((await ui.next(value=>value.type==="control_ack")).accepted,true);
   }
   emit({phase:"data",kind:command==="status"?"network":command,position:{x:0,y:0}});
   if (command === "sniff") {
    emit({phase:"data",kind:"target",position:{x:0.4,y:0.2}});
    const result = await ui.next(value=>value.commandId===accepted.commandId&&value.kind==="target");
    assert.deepEqual(result.position, {x:0.4,y:0.2});
   }
   emit({phase:"end",status:command==="sniff"?"cancelled":"success"});
   assert.equal((await ui.next(value=>value.type==="command_event"&&value.phase==="end"&&value.commandId===accepted.commandId)).command,command);
  }
  const pendingResponse=await fetch(base+"/api/command",{method:"POST",body:"sniff 112233445566"});
  const pending=await pendingResponse.json();await device.next(value=>value.type==="command");
  const closed=new Promise(resolve=>device.socket.once("close",resolve));device.socket.close();await closed;
  await ui.next(value=>value.type==="device_connection"&&!value.connected);
  const cancel=await fetch(base+"/api/control",{method:"POST",body:JSON.stringify({commandId:pending.commandId,action:"cancel"})});
  assert.equal(cancel.status,202,"Cancel must be retained while root is off-network");
  device=await connect(deviceUrl,{commandId:pending.commandId,command:"sniff"});sockets.push(device.socket);
  const replayedControl=await device.next(value=>value.type==="command_control");assert.equal(replayedControl.action,"cancel");
  device.socket.send(JSON.stringify({type:"control_ack",commandId:pending.commandId,controlId:replayedControl.controlId,accepted:true}));
  device.socket.send(JSON.stringify({type:"command_event",commandId:pending.commandId,command:"sniff",sequence:sequence++,phase:"end",status:"cancelled"}));
  await ui.next(value=>value.type==="command_event"&&value.commandId===pending.commandId&&value.phase==="end");
  const telemetry={type:"network_status",nodes:[{board:1,mac:"44:33:22:11:00:01",online:true}],meshChannel:11};
  device.socket.send(JSON.stringify(telemetry));
  const live=await ui.next(value=>value.type==="network_status");
  assert.equal(live.stale,false);
  assert.ok(Number.isInteger(live.receivedAt));
  const refreshed=await connect(`ws://127.0.0.1:${port}/ws?role=ui`);sockets.push(refreshed.socket);
  assert.deepEqual(await refreshed.next(value=>value.type==="network_status"),live);
  device.socket.close();
  const stale=await ui.next(value=>value.type==="network_status"&&value.stale);
  assert.equal(stale.receivedAt,live.receivedAt);
  device=await connect(deviceUrl);sockets.push(device.socket);
  const reopened=await connect(`ws://127.0.0.1:${port}/ws?role=ui`);sockets.push(reopened.socket);
  assert.deepEqual(await reopened.next(value=>value.type==="network_status"),stale);
  device.socket.send(JSON.stringify(telemetry));
  assert.equal((await ui.next(value=>value.type==="network_status"&&!value.stale)).meshChannel,11);
  console.log("PASS command lifecycles, session controls, and telemetry freshness across reconnection");
  const mac="112233445566";
  assert.equal((await fetch(base+"/api/command",{method:"POST",body:"autoscan"})).status,202);
  let firstScanId;
  for (const [index,mode] of ["autoscan","focus","focus","focus","focus","autoscan","autoscan"].entries()) {
    device.socket.send(JSON.stringify({...telemetry,modelSynced:true}));
    const request=await device.next(value=>value.type==="command");
    assert.equal(request.command,mode);
    if (mode==="focus") assert.equal(request.params.mac,mac);
    assert.equal(request.params.roundNumber,undefined);
    const emit=event=>device.socket.send(JSON.stringify({type:"command_event",command:mode,commandId:request.commandId,sequence:sequence++,...event}));
    const running=await ui.next(value=>value.currentRound?.id===request.commandId);
    assert.equal(running.currentRound.number,index+1);
    if (index) assert.equal(running.previousRound.number,index);
    if (!index) {
      firstScanId=request.commandId;
      emit({phase:"data",kind:"shortlist",candidates:[{mac,channel:6}]});
      await ui.next(value=>value.kind==="shortlist");
      const selection=await fetch(base+"/api/command",{method:"POST",headers:{"Content-Type":"application/json"},
        body:JSON.stringify({command:"focus",params:{mac,channel:6,scanId:request.commandId}})});
      assert.equal(selection.status,202);
      emit({phase:"data",kind:"batch",squareSideMeters:2,results:[
        {mac,rssi:[-54,-57,-59,-60],samples:[3,5,4,3]},
        {mac:"223344556677",rssi:[-54,-57,-59,-60],samples:[3,5,4,2]}
      ]});
      const batch=await ui.next(value=>value.commandId===request.commandId&&value.kind==="batch");
      assert.deepEqual(Object.keys(batch.results[0].pcModels.estimates),["ridge","knn","forest","mlp","weightedGrid"]);
      assert.deepEqual(batch.results[0].pcModels.meanRssi,[-54,-57,-59,-60]);
      assert.ok(Math.abs(batch.results[0].pcModels.estimates.weightedGrid.x-0.766987)<1e-5);
      assert.match(batch.results[1].pcModels.status,/complete four-receiver window/);
    }
    if (index===2) {
      emit({phase:"data",kind:"target",targetMac:mac,position:{x:1,y:2},squareSideMeters:2,
        rssiWindows:[[-54,-57,-59,-60],[-54,null,-59,-60]],sampleWindows:[[1,2,3,4],[1,0,3,4]]});
      const target=await ui.next(value=>value.commandId===request.commandId&&value.kind==="target");
      assert.equal(target.pcModels.windowsUsed,1);
      assert.equal(target.pcModels.windowsTotal,2);
      assert.ok(Number.isFinite(target.pcModels.estimates.mlp.y));
    }
    if (index===6) emit({phase:"error",code:"START_ACK_FAILED",message:"Start acknowledgement failed."});
    emit({phase:"end",status:index===0 || index===2 ? "success" : "failed"});
    const ended=await ui.next(value=>value.previousRound?.id===request.commandId && !value.currentRound);
    assert.equal(ended.autoLoop,index!==6);
    if (index===2) assert.equal(ended.previousRound.results[0].x,1);
    if (index===4) assert.equal(ended.focusedMac,null);
    if (index===6) assert.match(ended.pauseReason,/acknowledgement/);
  }
  const restart=await fetch(base+"/api/command",{method:"POST",body:"autoscan"});
  assert.equal(restart.status,202);
  const {commandId}=await restart.json();
  const restarted=await ui.next(value=>value.currentRound?.id===commandId);
  assert.equal(restarted.currentRound.number,1);
  assert.equal(restarted.previousRound,null);
  const oldCandidate=await fetch(base+"/api/command",{method:"POST",headers:{"Content-Type":"application/json"},
    body:JSON.stringify({command:"focus",params:{mac,channel:6,scanId:firstScanId}})});
  assert.equal(oldCandidate.status,409);
  console.log("PASS numbered rounds, focused success resets misses, two misses restore normal scanning, ACK failure pauses");
 }finally{sockets.forEach(socket=>socket.terminate());server.kill();}
})().catch(error=>{console.error(error);process.exitCode=1;});
