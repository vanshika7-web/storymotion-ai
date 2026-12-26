import express from "express";
import multer from "multer";
import cors from "cors";
import fs from "fs";
import path from "path";
import os from "os";
import crypto from "crypto";
import { fileURLToPath } from "url";
import { spawn } from "child_process";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = process.env.PORT || 3000;
const COMFY_URL = (process.env.COMFYUI_URL || "http://127.0.0.1:8188").replace(/\/$/,"");
const OUTPUT = path.resolve(process.env.OUTPUT_DIR || "./outputs");
const WORKFLOW = path.resolve(process.env.COMFY_WORKFLOW || "./workflow_api.json");
const upload = multer({dest:path.join(os.tmpdir(),"storymotion-uploads"), limits:{fileSize:20*1024*1024}});
const jobs = new Map();
fs.mkdirSync(OUTPUT,{recursive:true});
app.use(cors());
app.use(express.json({limit:"20mb"}));
app.use(express.static(path.join(__dirname,"public")));
app.use("/outputs",express.static(OUTPUT));

async function comfy(pathname, opts={}) {
  const r = await fetch(COMFY_URL + pathname, opts);
  if(!r.ok) throw new Error(`ComfyUI ${r.status}: ${await r.text()}`);
  return r.json();
}
function splitScenes(script) {
  const chunks = script.split(/(?=^\s*(?:SCENE\s+\d+|INT\.|EXT\.|ACT\s+\d+|CHAPTER\s+\d+)\b)/im)
    .map(x=>x.trim()).filter(Boolean);
  if(chunks.length>1) return chunks.map((text,i)=>({title:(text.split("\n")[0]||`Scene ${i+1}`).slice(0,90),text}));
  return script.split(/\n\s*\n/).map(x=>x.trim()).filter(Boolean).map((text,i)=>({title:`Scene ${i+1}`,text}));
}
function replaceMarkers(obj, prompt, imageName) {
  for(const node of Object.values(obj)) {
    if(!node || typeof node!=="object" || !node.inputs) continue;
    for(const [k,v] of Object.entries(node.inputs)) {
      if(typeof v==="string") {
        if(v.includes("__PROMPT__")) node.inputs[k]=v.replaceAll("__PROMPT__",prompt);
        if(v.includes("__REFERENCE_IMAGE__")) node.inputs[k]=v.replaceAll("__REFERENCE_IMAGE__",imageName||"");
      }
    }
  }
  return obj;
}
async function uploadRef(file) {
  const fd = new FormData();
  fd.append("image",new Blob([fs.readFileSync(file.path)],{type:file.mimetype}),file.originalname);
  fd.append("overwrite","true");
  const r=await fetch(COMFY_URL+"/upload/image",{method:"POST",body:fd});
  if(!r.ok) throw new Error("Could not upload reference image to ComfyUI: "+await r.text());
  const d=await r.json(); return d.name;
}
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function waitForHistory(pid, timeoutMs=30*60*1000) {
  const start=Date.now();
  while(Date.now()-start<timeoutMs) {
    const h=await comfy("/history/"+pid);
    if(h[pid]?.status?.completed) return h[pid];
    if(h[pid]?.status?.status_str==="error") throw new Error("ComfyUI workflow failed; inspect ComfyUI server logs.");
    await sleep(2500);
  }
  throw new Error("Timed out waiting for ComfyUI. Increase timeout or check the GPU server.");
}
function collectVideos(history) {
  const found=[];
  for(const node of Object.values(history.outputs||{})) for(const kind of ["videos","gifs"]) for(const f of (node[kind]||[])) found.push(f);
  return found;
}
async function downloadComfyFile(file,dest) {
  const qs=new URLSearchParams({filename:file.filename,subfolder:file.subfolder||"",type:file.type||"output"});
  const r=await fetch(COMFY_URL+"/view?"+qs);
  if(!r.ok) throw new Error("Unable to download generated clip from ComfyUI.");
  fs.writeFileSync(dest,Buffer.from(await r.arrayBuffer()));
}
function runFfmpeg(args) {
  return new Promise((resolve,reject)=>{
    const p=spawn(process.env.FFMPEG_PATH||"ffmpeg",args);
    let err="";p.stderr.on("data",d=>err+=d.toString());
    p.on("error",reject);p.on("close",c=>c===0?resolve():reject(new Error("FFmpeg failed: "+err.slice(-1800))));
  });
}
async function processJob(job, files) {
  try {
    if(!fs.existsSync(WORKFLOW)) throw new Error("Missing workflow_api.json. Add a ComfyUI API-format workflow containing __PROMPT__ and optionally __REFERENCE_IMAGE__ markers.");
    const raw=JSON.parse(fs.readFileSync(WORKFLOW,"utf8"));
    let referenceName="";
    if(files.length) referenceName=await uploadRef(files[0]);
    const scenes=job.scenes;
    const clips=[];
    for(let i=0;i<scenes.length;i++) {
      const scene=scenes[i];scene.status="generating";
      job.progress=Math.round((i/scenes.length)*85);
      job.message=`Generating scene ${i+1} of ${scenes.length}`;
      const workflow=replaceMarkers(structuredClone(raw),
        `${job.style}. ${job.continuity}. ${scene.text}. Maintain visual continuity, cinematic composition, clear character actions. ${job.language} dialogue where supported.`,
        referenceName);
      const result=await comfy("/prompt",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({prompt:workflow,client_id:job.id})});
      const history=await waitForHistory(result.prompt_id);
      const videos=collectVideos(history);
      if(!videos.length) throw new Error("Workflow completed but returned no video/gif output. Ensure the workflow ends in a video combine/save node.");
      const clipPath=path.join(OUTPUT,`${job.id}-scene-${String(i+1).padStart(3,"0")}.mp4`);
      await downloadComfyFile(videos[0],clipPath);
      clips.push(clipPath);scene.status="completed";scene.output=path.basename(clipPath);
    }
    job.message="Assembling episode with FFmpeg…";job.progress=90;
    const listPath=path.join(OUTPUT,`${job.id}-concat.txt`);
    fs.writeFileSync(listPath,clips.map(p=>`file '${p.replace(/'/g,"'\\''")}'`).join("\n"));
    const finalPath=path.join(OUTPUT,`${job.id}-episode.mp4`);
    await runFfmpeg(["-y","-f","concat","-safe","0","-i",listPath,"-c","copy",finalPath]);
    job.status="completed";job.progress=100;job.message="Episode assembled successfully.";job.download_url=`/outputs/${path.basename(finalPath)}`;
  } catch(e) {
    job.status="failed";job.message=e.message;job.error=e.message;
  } finally {
    for(const f of files) try{fs.unlinkSync(f.path)}catch{}
  }
}
app.get("/api/health",async(req,res)=>{
  let online=false,detail="";
  try{await comfy("/system_stats");online=true}catch(e){detail=e.message}
  res.json({ok:true,comfyui:online,comfyui_url:COMFY_URL,workflow_configured:fs.existsSync(WORKFLOW),detail});
});
app.post("/api/jobs",upload.array("references",12),async(req,res)=>{
  const {title="Untitled episode",screenplay="",duration_seconds="900",aspect_ratio="9:16",style="2D Chinese donghua",language="English",continuity=""}=req.body;
  if(!screenplay.trim()) return res.status(400).json({error:"Screenplay is required."});
  let scenes=splitScenes(screenplay);
  if(!scenes.length) return res.status(400).json({error:"Could not find any scenes in the screenplay."});
  const job={id:crypto.randomUUID(),title,duration_seconds:Number(duration_seconds),aspect_ratio,style,language,continuity,scenes:scenes.map(s=>({...s,status:"queued"})),status:"processing",progress:0,message:"Episode queued"};
  jobs.set(job.id,job);res.json({id:job.id,status:job.status,scenes:job.scenes});
  processJob(job,req.files||[]);
});
app.get("/api/jobs/:id",(req,res)=>{const j=jobs.get(req.params.id);if(!j)return res.status(404).json({error:"Job not found. Jobs are stored in memory; a server restart clears the job list."});res.json(j)});
app.listen(PORT,()=>console.log(`StoryMotion server listening on ${PORT}`));
