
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
const ROOT = path.resolve(__dirname, "..");
const PUBLIC_DIR = path.join(ROOT, "public");

const app = express();
const PORT = process.env.PORT || 3000;

const COMFY_URL = (
  process.env.COMFYUI_URL || "http://127.0.0.1:8188"
).replace(/\/$/, "");

const OUTPUT = path.resolve(
  process.env.OUTPUT_DIR || path.join(ROOT, "outputs")
);

const WORKFLOW = path.resolve(
  process.env.COMFY_WORKFLOW || path.join(ROOT, "workflow_api.json")
);

const upload = multer({
  dest: path.join(os.tmpdir(), "storymotion-uploads"),
  limits: { fileSize: 20 * 1024 * 1024 }
});

const jobs = new Map();

fs.mkdirSync(OUTPUT, { recursive: true });

app.use(cors());
app.use(express.json({ limit: "20mb" }));

// Serve the frontend from the root-level public folder.
app.use(express.static(PUBLIC_DIR));
app.use("/outputs", express.static(OUTPUT));

// Homepage
app.get("/", (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, "index.html"));
});

// Health check
app.get("/api/health", async (req, res) => {
  let online = false;
  let detail = "";

  try {
    await comfy("/system_stats");
    online = true;
  } catch (e) {
    detail = e.message;
  }

  res.json({
    ok: true,
    frontend_exists: fs.existsSync(
      path.join(PUBLIC_DIR, "index.html")
    ),
    comfyui: online,
    comfyui_url: COMFY_URL,
    workflow_configured: fs.existsSync(WORKFLOW),
    detail
  });
});

async function comfy(pathname, opts = {}) {
  const response = await fetch(COMFY_URL + pathname, opts);

  if (!response.ok) {
    throw new Error(
      `ComfyUI ${response.status}: ${await response.text()}`
    );
  }

  return response.json();
}

function splitScenes(script) {
  const chunks = script
    .split(/(?=^\s*(?:SCENE\s+\d+|INT\.|EXT\.|ACT\s+\d+|CHAPTER\s+\d+)\b)/im)
    .map(x => x.trim())
    .filter(Boolean);

  if (chunks.length > 1) {
    return chunks.map((text, i) => ({
      title: (text.split("\n")[0] || `Scene ${i + 1}`).slice(0, 90),
      text
    }));
  }

  return script
    .split(/\n\s*\n/)
    .map(x => x.trim())
    .filter(Boolean)
    .map((text, i) => ({
      title: `Scene ${i + 1}`,
      text
    }));
}

function replaceMarkers(obj, prompt, imageName) {
  for (const node of Object.values(obj)) {
    if (!node || typeof node !== "object" || !node.inputs) continue;

    for (const [key, value] of Object.entries(node.inputs)) {
      if (typeof value !== "string") continue;

      if (value.includes("__PROMPT__")) {
        node.inputs[key] = value.replaceAll("__PROMPT__", prompt);
      }

      if (value.includes("__REFERENCE_IMAGE__")) {
        node.inputs[key] = node.inputs[key].replaceAll(
          "__REFERENCE_IMAGE__",
          imageName || ""
        );
      }
    }
  }

  return obj;
}

async function uploadRef(file) {
  const form = new FormData();

  form.append(
    "image",
    new Blob([fs.readFileSync(file.path)], {
      type: file.mimetype
    }),
    file.originalname
  );

  form.append("overwrite", "true");

  const response = await fetch(COMFY_URL + "/upload/image", {
    method: "POST",
    body: form
  });

  if (!response.ok) {
    throw new Error(
      "Could not upload reference image to ComfyUI: " +
      await response.text()
    );
  }

  const data = await response.json();
  return data.name;
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function waitForHistory(promptId, timeoutMs = 30 * 60 * 1000) {
  const start = Date.now();

  while (Date.now() - start < timeoutMs) {
    const history = await comfy("/history/" + promptId);

    if (history[promptId]?.status?.completed) {
      return history[promptId];
    }

    if (history[promptId]?.status?.status_str === "error") {
      throw new Error(
        "ComfyUI workflow failed. Check the ComfyUI server logs."
      );
    }

    await sleep(2500);
  }

  throw new Error(
    "Timed out waiting for ComfyUI. Check the GPU server."
  );
}

function collectVideos(history) {
  const found = [];

  for (const node of Object.values(history.outputs || {})) {
    for (const kind of ["videos", "gifs"]) {
      for (const file of node[kind] || []) {
        found.push(file);
      }
    }
  }

  return found;
}

async function downloadComfyFile(file, destination) {
  const params = new URLSearchParams({
    filename: file.filename,
    subfolder: file.subfolder || "",
    type: file.type || "output"
  });

  const response = await fetch(
    COMFY_URL + "/view?" + params
  );

  if (!response.ok) {
    throw new Error("Unable to download generated clip from ComfyUI.");
  }

  fs.writeFileSync(
    destination,
    Buffer.from(await response.arrayBuffer())
  );
}

function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    const process = spawn(
      process.env.FFMPEG_PATH || "ffmpeg",
      args
    );

    let errorText = "";

    process.stderr.on("data", data => {
      errorText += data.toString();
    });

    process.on("error", reject);

    process.on("close", code => {
      if (code === 0) {
        resolve();
      } else {
        reject(
          new Error("FFmpeg failed: " + errorText.slice(-1800))
        );
      }
    });
  });
}

async function processJob(job, files) {
  try {
    if (!fs.existsSync(WORKFLOW)) {
      throw new Error(
        "Missing workflow_api.json. A ComfyUI API workflow is required."
      );
    }

    const raw = JSON.parse(
      fs.readFileSync(WORKFLOW, "utf8")
    );

    let referenceName = "";

    if (files.length) {
      referenceName = await uploadRef(files[0]);
    }

    const clips = [];

    for (let i = 0; i < job.scenes.length; i++) {
      const scene = job.scenes[i];

      scene.status = "generating";
      job.progress = Math.round((i / job.scenes.length) * 85);
      job.message = `Generating scene ${i + 1} of ${job.scenes.length}`;

      const workflow = replaceMarkers(
        structuredClone(raw),
        `${job.style}. ${job.continuity}. ${scene.text}. Maintain visual continuity, cinematic composition, clear character actions. ${job.language} dialogue where supported.`,
        referenceName
      );

      const result = await comfy("/prompt", {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          prompt: workflow,
          client_id: job.id
        })
      });

      const history = await waitForHistory(result.prompt_id);
      const videos = collectVideos(history);

      if (!videos.length) {
        throw new Error(
          "Workflow returned no video output. Check the video save node."
        );
      }

      const clipPath = path.join(
        OUTPUT,
        `${job.id}-scene-${String(i + 1).padStart(3, "0")}.mp4`
      );

      await downloadComfyFile(videos[0], clipPath);

      clips.push(clipPath);

      scene.status = "completed";
      scene.output = path.basename(clipPath);
    }

    job.message = "Assembling episode with FFmpeg...";
    job.progress = 90;

    const listPath = path.join(
      OUTPUT,
      `${job.id}-concat.txt`
    );

    fs.writeFileSync(
      listPath,
      clips.map(file => `file '${file.replace(/'/g, "'\\''")}'`).join("\n")
    );

    const finalPath = path.join(
      OUTPUT,
      `${job.id}-episode.mp4`
    );

    await runFfmpeg([
      "-y",
      "-f", "concat",
      "-safe", "0",
      "-i", listPath,
      "-c", "copy",
      finalPath
    ]);

    job.status = "completed";
    job.progress = 100;
    job.message = "Episode assembled successfully.";
    job.download_url = `/outputs/${path.basename(finalPath)}`;

  } catch (error) {
    job.status = "failed";
    job.message = error.message;
    job.error = error.message;

  } finally {
    for (const file of files) {
      try {
        fs.unlinkSync(file.path);
      } catch {}
    }
  }
}

// Create video generation job
app.post(
  "/api/jobs",
  upload.array("references", 12),
  async (req, res) => {
    const {
      title = "Untitled episode",
      screenplay = "",
      duration_seconds = "900",
      aspect_ratio = "9:16",
      style = "3D semi-realistic Chinese anime",
      language = "English",
      continuity = ""
    } = req.body;

    if (typeof screenplay !== "string" || !screenplay.trim()) {
      return res.status(400).json({
        error: "Screenplay is required."
      });
    }

    const scenes = splitScenes(screenplay);

    if (!scenes.length) {
      return res.status(400).json({
        error: "Could not find any scenes in the screenplay."
      });
    }

    const job = {
      id: crypto.randomUUID(),
      title,
      duration_seconds: Number(duration_seconds),
      aspect_ratio,
      style,
      language,
      continuity,
      scenes: scenes.map(scene => ({
        ...scene,
        status: "queued"
      })),
      status: "processing",
      progress: 0,
      message: "Episode queued"
    };

    jobs.set(job.id, job);

    res.json({
      id: job.id,
      status: job.status,
      scenes: job.scenes
    });

    processJob(job, req.files || []);
  }
);

// Check job progress
app.get("/api/jobs/:id", (req, res) => {
  const job = jobs.get(req.params.id);

  if (!job) {
    return res.status(404).json({
      error: "Job not found. Server restarts clear the job list."
    });
  }

  res.json(job);
});

app.listen(PORT, () => {
  console.log(`StoryMotion server listening on ${PORT}`);
});
