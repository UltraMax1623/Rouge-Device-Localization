// Cytoscape selection/inspection pattern shared with PCAP_flow/dashboard.html.
(() => {
  const status = document.getElementById("mapStatus");
  const details = document.getElementById("mapDetails");
  const emptyState = document.getElementById("mapEmpty");
  const scrollZoom = document.getElementById("mapScrollZoom");
  const reports = new Map();
  let layoutKey = null;
  let configureResult = null;
  let pendingSniffEnd = false;
  let targetResult=null;
  let batchResult=null;
  const sniffReports=new Map();
  if (typeof cytoscape !== "function") {
    status.textContent = "Map library unavailable. Run npm install in UI and restart the backend.";
    emptyState.hidden = true;
    scrollZoom.disabled = true;
    window.nodeMap = { event() {} }; return;
  }
  const antenna = document.createElement("canvas");
  antenna.width = antenna.height = 96;
  const icon = antenna.getContext("2d");
  icon.scale(3, 3);
  icon.strokeStyle = "#ffffff";
  icon.fillStyle = "#ffffff";
  icon.lineWidth = 1.8;
  icon.lineCap = "round";
  icon.beginPath();
  icon.moveTo(10, 25);
  icon.lineTo(16, 14);
  icon.lineTo(22, 25);
  icon.moveTo(13, 21);
  icon.lineTo(19, 21);
  icon.stroke();
  for (const radius of [5, 9]) {
    for (const angle of [0, Math.PI]) {
      icon.beginPath();
      icon.arc(16, 12, radius, angle - 0.6, angle + 0.6);
      icon.stroke();
    }
  }
  icon.beginPath();
  icon.arc(16, 12, 1.75, 0, Math.PI * 2);
  icon.fill();
  const antennaImage = antenna.toDataURL();
  const graph = cytoscape({
    container: document.getElementById("nodeMap"), elements: [],
    layout: { name: "preset" }, autoungrabify: true,
    minZoom: 0.02, maxZoom: 8, userZoomingEnabled: scrollZoom.checked,
    style: [
      { selector: "node", style: { label: "data(label)", "background-color": "#319cf0",
        color: "#15263d", "text-valign": "bottom", "text-margin-y": 8,
        "font-size": 12, "text-wrap": "wrap", "text-max-width": 130,
        width: 38, height: 38, "border-width": 3, "border-color": "#fff" } },
      { selector: "node.anchor", style: {
        shape: "round-rectangle",
        "background-image": antennaImage,
        "background-width": "84%",
        "background-height": "84%",
        "background-color": "#236eaa",
        "border-width": 2
      } },
      { selector: "node.root", style: { "background-color": "#15796d", width: 44, height: 44 } },
      { selector: "node.target", style: { "background-color": "#ffb020", shape:"diamond", width:42,height:42 } },
      { selector: "node.batch-target", style: {
        width: 24, height: 24, "border-width": 2, "border-color": "#995400",
        "z-index": 2, "font-weight": 700, "text-background-color": "#ffffff",
        "text-background-opacity": 0.9, "text-background-padding": 2
      } },
      { selector: "node.range-estimate", style: {
        "background-color": "#2474bf", shape: "ellipse", width: 16, height: 16,
        "text-valign": "top", "text-margin-y": -8, "z-index": 3
      } },
      { selector: "edge", style: { label: "data(label)", width: 2, "line-color": "#9eafc2",
        "font-size": 11, "text-background-color": "#fff", "text-background-opacity": 0.9 } },
      { selector: "edge.sniff", style: { "line-color":"#d8a244", "line-style":"dashed" } },
      { selector: ":selected", style: { "border-color": "#ffb020", "line-color": "#ffb020" } }
    ]
  });
  function fitMap() {
    emptyState.hidden = graph.elements().nonempty();
    if (emptyState.hidden) {
      graph.fit(undefined, 48);
      if (graph.zoom() > 1.6) graph.zoom(1.6);
      graph.center();
    }
  }
  document.getElementById("mapFit").onclick = fitMap;
  document.getElementById("mapZoomIn").onclick = () => graph.zoom(graph.zoom()*1.3);
  document.getElementById("mapZoomOut").onclick = () => graph.zoom(graph.zoom()/1.3);
  scrollZoom.onchange = () => graph.userZoomingEnabled(scrollZoom.checked);
  graph.on("tap", "node", event => {
    if (event.target.hasClass("range-estimate")) {
      const { x, y } = event.target.data("coordinates");
      details.textContent = `${event.target.data("targetMac")}\nRange-based estimate: (${x.toFixed(3)}, ${y.toFixed(3)}) m`;
      return;
    }
    if(event.target.hasClass("target") && !event.target.hasClass("batch-target") && targetResult) {
      const p=event.target.data("coordinates");
      details.textContent=`Target ${targetResult.targetMac}\nPosition: (${p.x.toFixed(3)}, ${p.y.toFixed(3)}) m\n${targetResult.message}`;
      return;
    }
    const report = reports.get(event.target.id());
    if (event.target.hasClass("batch-target")) {
      const point=event.target.data("coordinates");
      const method=point.method==="weighted-grid" ? "Weighted grid" : "Rough estimate";
      details.textContent=`${event.target.id()}\n${method}: (${point.x.toFixed(2)}, ${point.y.toFixed(2)}) m`;
      return;
    }
    if(!report)return;
    details.textContent = `${report.reporterMac}\nPosition: (${report.position.x.toFixed(3)}, ${report.position.y.toFixed(3)}) m\nStatus: ${report.status}\n` +
      (report.distances || []).map(d => `${d.targetMac}: ${Number.isFinite(d.meters) ? d.meters.toFixed(3)+" m" : d.status}`).join("\n");
  });
  graph.on("tap", "edge", event => {
    const edge = event.target;
    if(edge.hasClass("sniff")) {
      const mac = edge.target().data("targetMac") || edge.target().id();
      details.textContent=`${edge.source().id()} to target ${mac}: ${edge.data("label")} (mean across valid capture cycles)`;
      return;
    }
    if (edge.hasClass("measured-link")) {
      details.textContent = `${edge.source().id()} to ${edge.target().id()}\nMeasured layout: ${edge.data("label")}`;
      return;
    }
    const lines = [];
    for (const [a,b] of [[edge.source().id(),edge.target().id()],[edge.target().id(),edge.source().id()]]) {
      const d = reports.get(a)?.distances?.find(d => d.targetMac === b);
      lines.push(`${a} -> ${b}: ${Number.isFinite(d?.meters) ? d.meters.toFixed(3)+" m" : "unavailable"}`);
    }
    details.textContent = lines.join("\n");
  });
  function batchMapStatus() {
    const { results } = batchResult;
    const count = graph.nodes(".batch-target").length;
    if (count) return `${count}/${results.length} shortlist positions estimated.`;
    if (!results.length) return "Auto Scan found no eligible devices in this pass.";
    if (results.every(row=>row.status==="Configure nodes first"))
      return "Run Configure nodes to place targets on the map.";
    return `No positions estimated for ${results.length} shortlisted ${results.length===1?"device":"devices"}. See Discovered devices for details.`;
  }
  function addRangeEstimate(mac, point, scale, label) {
    if (!Number.isFinite(point?.x) || !Number.isFinite(point?.y)) return mac;
    const id = `range-${mac}`;
    const coordinates = `(${point.x.toFixed(2)}, ${point.y.toFixed(2)}) m`;
    graph.add({data:{id,label:`${label}\n${coordinates}`,coordinates:point,targetMac:mac},classes:"target range-estimate",
      position:{x:point.x*scale,y:-point.y*scale}});
    return id;
  }
  function render(showBatch=true) {
    const elements = [], placed = new Set(), unavailable = [];
    const positions=[...reports.values()].map(r=>r.position).filter(p=>Number.isFinite(p?.x)&&Number.isFinite(p?.y));
    let separation=Infinity;
    for(let i=0;i<positions.length;i++) for(let j=i+1;j<positions.length;j++) {
      const distance=Math.hypot(positions[i].x-positions[j].x,positions[i].y-positions[j].y);
      if(distance>1e-9) separation=Math.min(separation,distance);
    }
    const scale=Number.isFinite(separation) ? Math.max(80,110/separation) : 80;
    graph.scratch("metreScale",scale);
    for (const report of reports.values()) {
      const p = report.position;
      if (!Number.isFinite(p?.x) || !Number.isFinite(p?.y)) { unavailable.push(report.reporterMac); continue; }
      placed.add(report.reporterMac);
      const root = p.x === 0 && p.y === 0 && report.reporterMac.endsWith(":01");
      elements.push({ data: { id: report.reporterMac, label: `${root ? "ROOT " : ""}${report.reporterMac.slice(-2)}\n(${p.x.toFixed(2)}, ${p.y.toFixed(2)}) m` },
        classes: root ? "anchor root" : "anchor", position: { x: p.x*scale, y: -p.y*scale } });
    }
    const ids = [...placed];
    for (let i=0;i<ids.length;i++) for(let j=i+1;j<ids.length;j++) {
      const source = reports.get(ids[i]), target = reports.get(ids[j]);
      const measuredLink = source.position.status === "measured" && target.position.status === "measured";
      let distance;
      if (measuredLink) {
        // The perimeter is 01–02–04–03. Leave the centre clear for the target marker.
        if (source.board + target.board === 5) continue;
        distance = Math.hypot(source.position.x - target.position.x, source.position.y - target.position.y);
      } else {
        const values = [source.distances?.find(d=>d.targetMac===ids[j])?.meters,
          target.distances?.find(d=>d.targetMac===ids[i])?.meters].filter(Number.isFinite);
        if (values.length) distance = values.reduce((a,b)=>a+b,0)/values.length;
      }
      if (Number.isFinite(distance)) elements.push({
        data: { id: `${ids[i]}-${ids[j]}`, source: ids[i], target: ids[j], label: `${distance.toFixed(2)} m` },
        classes: measuredLink ? "measured-link" : ""
      });
    }
    graph.elements().remove(); graph.add(elements); fitMap();
    const error = [...reports.values()].find(r=>Number.isFinite(r.position?.fitRmseMeters))?.position.fitRmseMeters;
    const measured = [...reports.values()].some(r=>r.position?.status === "measured");
    const description = measured ? "Measured anchor layout. " :
      placed.size===2 ? "Direction is arbitrary with two nodes. " : "Relative orientation; distances are RSSI estimates. ";
    status.textContent = `${placed.size}/${reports.size} nodes positioned. ${description}` +
      (Number.isFinite(error) ? `Fit RMSE: ${error.toFixed(3)} m. ` : "") +
      (unavailable.length ? `No position: ${unavailable.join(", ")}` : "");
    details.textContent = "Select a node or connection for details. Drag the background to pan.";
    if (showBatch && batchResult && layoutKey===`${batchResult.layoutBootId}:${batchResult.layoutRevision}`) {
      for (const point of batchResult.results) {
        if (!Number.isFinite(point.x) || !Number.isFinite(point.y) || graph.getElementById(point.mac).nonempty()) continue;
        const label = point.method === "weighted-grid" ? `${point.mac}\nWeighted grid` : point.mac;
        graph.add({data:{id:point.mac,label,coordinates:point},classes:"target batch-target",
          position:{x:point.x*scale,y:-point.y*scale}});
        addRangeEstimate(point.mac, point.rangePosition, scale, `Range-based · ${point.mac.slice(-5)}`);
      }
      status.textContent=batchMapStatus();
      fitMap();
    }
  }
  function applyConfigureDistances() {
    if(configureResult?.status!=="success")return;
    for(const report of configureResult.reports.values()) {
      if(layoutKey===`${report.layoutBootId}:${report.layoutRevision}` && reports.has(report.reporterMac))
        reports.get(report.reporterMac).distances=report.distances||[];
    }
  }
  window.nodeMap = {
    resize() {graph.resize();fitMap();},
    clearFocus() {
      targetResult=null;
      sniffReports.clear();
      pendingSniffEnd=false;
      render();
    },
    applyLayout(snapshot) {
      if(snapshot.stale || !Number.isInteger(snapshot.layoutRevision))return;
      const key=`${snapshot.layoutBootId}:${snapshot.layoutRevision}`;
      if(key===layoutKey)return;
      if(targetResult && targetResult.layoutBootId===snapshot.layoutBootId &&
          snapshot.layoutRevision < targetResult.layoutRevision) return;
      layoutKey=key;
      reports.clear();
      if(targetResult && key!==`${targetResult.layoutBootId}:${targetResult.layoutRevision}`) {
        targetResult=null;sniffReports.clear();pendingSniffEnd=false;
      }
      for(const node of snapshot.nodes||[]) {
        if(Number.isFinite(node.x)&&Number.isFinite(node.y))reports.set(node.mac,{
          reporterMac:node.mac,board:node.board,status:snapshot.layoutSource,
          distances:snapshot.nodes.filter(peer=>peer.board!==node.board &&
            Number.isFinite(node.rangesMeters?.[peer.board-1]) && node.rangesMeters[peer.board-1]>0)
            .map(peer=>({targetMac:peer.mac,meters:node.rangesMeters[peer.board-1]})),
          position:{x:node.x,y:node.y,status:snapshot.layoutSource,fitRmseMeters:snapshot.layoutFitRmseMeters}
        });
      }
      applyConfigureDistances();
      render();
      if(!reports.size)status.textContent="Run Configure to establish anchor positions.";
      if(pendingSniffEnd && targetResult) this.event({command:pendingSniffEnd,phase:"end"});
    },
    event(event) {
    if(["sniff","autoscan","focus"].includes(event.command)) {
      if(event.phase==="data" && event.kind==="batch") { batchResult=event;render();return; }
      if(event.phase === "start") {
        sniffReports.clear();targetResult=null;pendingSniffEnd=false;
        if(event.command==="sniff") batchResult=null;
        if(event.command!=="autoscan") graph.elements(".target, .sniff").remove();
        status.textContent=event.command==="autoscan"
          ? `Auto Scan running. ${batchResult && layoutKey===`${batchResult.layoutBootId}:${batchResult.layoutRevision}` ? batchMapStatus() : "Waiting for the first completed batch."}`
          : "Capturing target traffic; the map shows the active anchor layout.";
      }
      if(event.phase === "data" && event.kind === "sniff") {
        sniffReports.set(event.reporterMac,event);
      }
      if(event.phase === "data" && event.kind === "target")targetResult=event;
      if(event.phase === "end") {
        if(event.command==="autoscan" && !targetResult) return;
        pendingSniffEnd=targetResult && layoutKey!==`${targetResult.layoutBootId}:${targetResult.layoutRevision}` ? event.command : false;
        if(pendingSniffEnd)return;
        render(event.command!=="focus");
        const scale = graph.scratch("metreScale") || 80;
        if(Number.isFinite(targetResult?.position?.x)&&Number.isFinite(targetResult?.position?.y)) {
          const target=targetResult.targetMac;
          const label=targetResult.position.method==="weighted-grid" ? "WEIGHTED GRID" : "RANGE-BASED";
          if(graph.getElementById(target).empty())graph.add({data:{id:target,label:`${label}\n(${targetResult.position.x.toFixed(2)}, ${targetResult.position.y.toFixed(2)}) m`,coordinates:targetResult.position},classes:"target",position:{x:targetResult.position.x*scale,y:-targetResult.position.y*scale}});
          const rangeTarget = addRangeEstimate(target, targetResult.rangePosition, scale, "RANGE-BASED");
          const showRanges = rangeTarget !== target || targetResult.position.method !== "weighted-grid";
          for(const report of showRanges ? sniffReports.values() : []) {
            const value=report.distances?.[0]?.meters;
            if(Number.isFinite(value)&&!graph.getElementById(report.reporterMac).empty())graph.add({data:{id:`target-${report.reporterMac}`,source:report.reporterMac,target:rangeTarget,label:`${value.toFixed(2)} m`},classes:"sniff"});
          }
          status.textContent=targetResult.message;
        } else status.textContent=targetResult?.message||"No target position available. Check traffic and Configure anchor positions.";
        for(const [index,p] of (targetResult?.positionAlternatives||[]).entries()) {
          graph.add({data:{id:`alternative-${index}`,label:`Possible target ${index+1}`,coordinates:p},
            classes:"target",position:{x:p.x*scale,y:-p.y*scale}});
        }
        fitMap();
      }
      return;
    }
    if(event.command!=="conf")return;
    if(event.phase==="start" || configureResult?.id!==event.commandId)
      configureResult={id:event.commandId,status:null,reports:new Map()};
    if(event.phase==="start")status.textContent="Configuring. The map shows the active anchor layout.";
    if(event.phase==="data" && event.layoutRevision!=null)configureResult.reports.set(event.reporterMac,event);
    if(event.phase==="end") {
      configureResult.status=event.status;
      if(event.status!=="success") {
        status.textContent="Configure ended without applying a new layout.";
        return;
      }
      applyConfigureDistances();
      render();
    }
  } };
})();

// Collection uses the same Cytoscape map component with measured square anchors.
(() => {
  if(typeof cytoscape!=="function")return;
  let graph=null,context=null;
  const details=()=>document.getElementById("collectionMapDetails");
  const scale=450;
  function fit(all=false){if(!graph)return;graph.resize();graph.fit(all?graph.elements():graph.elements().not(".estimate"),55);graph.center();}
  function estimate(window,L) {
    const d=[1,2,3,4].map(board=>{
      const receiver=window?.receivers?.find(r=>r.board===board);
      const perReceiver=receiver?.A!=null&&receiver?.n!=null;
      const a=perReceiver?receiver.A:window?.A,n=perReceiver?receiver.n:window?.n;
      if(!Number.isFinite(a)||!Number.isFinite(n)||n<=0||!Number.isFinite(receiver?.mean))return NaN;
      return 10**((a-receiver.mean)/(10*n));
    });
    if(!d.every(Number.isFinite))return null;
    const x=(d[0]**2-d[1]**2+d[2]**2-d[3]**2+2*L*L)/(4*L);
    const y=(d[0]**2-d[2]**2+d[1]**2-d[3]**2+2*L*L)/(4*L);
    return Number.isFinite(x)&&Number.isFinite(y)?{x,y}:null;
  }
  window.nodeMap=window.nodeMap||{};
  window.nodeMap.collection=(container,state)=>{
    if(!state||container.offsetParent===null)return;
    if(!graph) {
      graph=cytoscape({container,layout:{name:"preset"},autoungrabify:true,minZoom:.005,maxZoom:8,style:[
        {selector:"node",style:{label:"data(label)","background-color":"#c5d1dd",width:17,height:17,color:"#415972","font-size":11,"text-valign":"bottom","text-margin-y":7,"text-wrap":"wrap","text-max-width":125,"border-width":2,"border-color":"white"}},
        {selector:"node.anchor",style:{shape:"round-rectangle","background-color":"#078a95",width:32,height:32,color:"#155666","font-weight":"bold"}},
        {selector:"node.saved",style:{"background-color":"#179b66"}},
        {selector:"node.test",style:{shape:"diamond","border-color":"#326dd5"}},
        {selector:"node.actual",style:{shape:"diamond","background-color":"#ef9e1b",width:28,height:28,"border-color":"#bb740c","font-weight":"bold"}},
        {selector:"node.estimate",style:{shape:"star","background-color":"#357ee6",width:27,height:27,"font-weight":"bold","z-index":10}},
        {selector:"edge",style:{width:2,"line-color":"#9aafc0"}},
        {selector:":selected",style:{"border-color":"#6737c1","border-width":4}}
      ]});
      graph.on("tap","node",event=>{
        const data=event.target.data();
        details().textContent=data.description||data.label;
      });
      document.getElementById("collectionMapFit").onclick=()=>fit();
      document.getElementById("collectionMapEstimates").onclick=()=>fit(true);
    }
    const setup=state.setup||state.lastCapture?.setup;if(!setup)return;
    const L=setup.side_length_m;
    const key=`${setup.mesh_id}:${setup.environment_id}:${setup.dataset_split}:${state.session?.mac}:${state.pending?.id}:${state.pending?.attemptId}:${state.pending?.stage}:${Object.keys(state.pending?.windows||{}).length}:${state.savedRows}`;
    if(key===context){graph.resize();return;}context=key;
    const elements=[];
    [[0,0],[1,0],[0,1],[1,1]].forEach(([u,v],i)=>elements.push({data:{id:`anchor-${i+1}`,label:`Sniffer 0${i+1}`,description:`Sniffer 0${i+1}: (${(u*L).toFixed(3)}, ${(v*L).toFixed(3)}) m · measured corner`},position:{x:u*scale,y:v*scale},classes:"anchor"}));
    for(const [i,j] of [[1,2],[2,4],[4,3],[3,1]])elements.push({data:{id:`side-${i}-${j}`,source:`anchor-${i}`,target:`anchor-${j}`}});
    const points=setup.dataset_split==="test"?state.positions.unseen:state.positions.training;
    for(const p of points) {
      const saved=state.approved.find(a=>a.setup.mesh_id===setup.mesh_id&&a.setup.environment_id===setup.environment_id&&a.setup.target_id===p.id);
      const current=p.id===setup.target_id;
      elements.push({data:{id:p.id,label:current?`${p.id} · actual`:p.id,
        description:`${p.id}: (${(p.u*L).toFixed(3)}, ${(p.v*L).toFixed(3)}) m · ${saved?"approved":"pending"} · ${setup.dataset_split}`},
        position:{x:p.u*scale,y:p.v*scale},classes:`${saved?"saved ":""}${current?"actual ":""}${setup.dataset_split==="test"?"test":""}`});
    }
    const capture=state.pending||state.lastCapture;
    const estimateList=document.getElementById("collectionWindowEstimates");estimateList.replaceChildren();
    let count=0;
    if(capture&&capture.setup.mesh_id===setup.mesh_id&&capture.setup.environment_id===setup.environment_id&&capture.setup.dataset_split===setup.dataset_split) {
      for(let index=1;index<=3;index++) {
        const w=capture.windows[index],check=capture.review?.find(r=>r.index===index);
        if(!w||check?.errors.length)continue;const p=estimate(w,L);if(!p)continue;count++;
        const button=document.createElement("button");button.type="button";
        button.textContent=`W${index} · ${capture.setup.target_id}: (${p.x.toFixed(3)}, ${p.y.toFixed(3)}) m · baseline estimate`;
        const description=`Window ${index} baseline estimate: (${p.x.toFixed(3)}, ${p.y.toFixed(3)}) m\nActual ${capture.setup.target_id}: (${capture.setup.target_x_m}, ${capture.setup.target_y_m}) m\nRSSI A/n baseline estimate; not a trained ML prediction.`;
        button.onclick=()=>{details().textContent=description;};estimateList.append(button);
        const overlapping=elements.find(e=>e.classes==="estimate"&&Math.hypot(e.position.x-p.x/L*scale,e.position.y-p.y/L*scale)<1e-7);
        if(overlapping){overlapping.data.label+=` / W${index}`;overlapping.data.description+="\n"+description;continue;}
        elements.push({data:{id:`estimate-${index}`,label:`W${index} · ${capture.setup.target_id}`,
          description:`Window ${index} baseline estimate: (${p.x.toFixed(3)}, ${p.y.toFixed(3)}) m\nActual ${capture.setup.target_id}: (${capture.setup.target_x_m}, ${capture.setup.target_y_m}) m\nRSSI A/n baseline estimate; not a trained ML prediction. Overlapping markers retain their real coordinates.`},
          position:{x:p.x/L*scale,y:p.y/L*scale},classes:"estimate"});
      }
    }
    graph.elements().remove();graph.add(elements);fit();
    document.getElementById("collectionMapStatus").textContent=`Measured ${L} m square · y increases downward · ${count}/3 per-window baseline estimates available. Fit all estimates to include estimates beyond this view. Overlapping estimates share coordinates.`;
    if(count)details().textContent="Select W1, W2 or W3 for estimated coordinates. Select a saved position for its three recorded windows.";
  };
})();
