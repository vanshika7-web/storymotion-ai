import express from "express";
import path from "path";
import { fileURLToPath } from "url";
import { HfInference } from "@huggingface/inference";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.use(express.json({ limit: "10mb" }));
app.use(express.static(path.join(__dirname, "../public")));

app.get("/api/health", (_req, res) => {
  res.json({
    ok: true,
    providerConfigured: Boolean(process.env.HF_TOKEN),
    model: process.env.HF_VIDEO_MODEL || "Wan-AI/Wan2.2-TI2V-5B"
  });
});

app.post("/api/generate", async (req, res) => {
  const { prompt } = req.body || {};
  if (!prompt || typeof prompt !== "string") {
    return res.status(400).json({ error: "Add a scene prompt first." });
  }
  if (!process.env.HF_TOKEN) {
    return res.status(503).json({
      error: "Video engine is not connected. Add a valid HF_TOKEN on the server. The planner works, but no video has been generated."
    });
  }
  try {
    const hf = new HfInference(process.env.HF_TOKEN);
    const blob = await hf.textToVideo({
      model: process.env.HF_VIDEO_MODEL || "Wan-AI/Wan2.2-TI2V-5B",
      inputs: prompt
    });
    const buffer = Buffer.from(await blob.arrayBuffer());
    res.setHeader("Content-Type", "video/mp4");
    res.setHeader("Content-Disposition", 'attachment; filename="storymotion-scene.mp4"');
    res.send(buffer);
  } catch (err) {
    res.status(502).json({
      error: "The video provider could not complete this request.",
      detail: String(err?.message || err).slice(0, 500)
    });
  }
});

const port = Number(process.env.PORT || 3000);
app.listen(port, () => console.log(`StoryMotion engine listening on ${port}`));
