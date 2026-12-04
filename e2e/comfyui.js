import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const EXTENSION_URL = "/extensions/workflow-image-export";

async function isUp(url) {
  try {
    return (await fetch(`${url}/system_stats`)).ok;
  } catch (_) {
    return false;
  }
}

async function waitUntilUp(url, child, logFile, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child && child.exitCode !== null) {
      throw new Error(`ComfyUI exited with code ${child.exitCode} before it was ready; see ${logFile}`);
    }
    if (await isUp(url)) return;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`ComfyUI did not answer at ${url} within ${timeoutMs / 1000}s`);
}

// Solid-colour media for the media cases. The colours are what the cases look for in the export.
function writeMediaFixtures(inputDir) {
  const ffmpeg = spawnSync("ffmpeg", ["-version"], { stdio: "ignore" });
  if (ffmpeg.status !== 0) return { video: null };
  const video = "cwie_e2e_green.mp4";
  const result = spawnSync("ffmpeg", [
    "-y", "-loglevel", "error",
    "-f", "lavfi", "-i", "color=c=0x00ff00:s=320x240:d=2:r=8",
    "-pix_fmt", "yuv420p", path.join(inputDir, video),
  ]);
  return { video: result.status === 0 ? video : null };
}

function writeImageFixture(inputDir) {
  // 256x256 solid red PNG, built by hand so no image library is needed.
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(256 * 3).fill(Buffer.from([255, 0, 0]))]);
  const pixels = zlib.deflateSync(Buffer.concat(Array(256).fill(row)));
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf) => {
    let c = 0xffffffff;
    for (const byte of buf) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc(body));
    return Buffer.concat([len, body, sum]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(256, 0);
  ihdr.writeUInt32BE(256, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", pixels),
    chunk("IEND", Buffer.alloc(0)),
  ]);
  const image = "cwie_e2e_red.png";
  fs.writeFileSync(path.join(inputDir, image), png);
  return image;
}

// The served extension must be this checkout, or the run tests some other copy.
async function assertServesThisCheckout(url) {
  const webRoot = path.join(REPO_ROOT, "web");
  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".js") || entry.name.endsWith(".css")) files.push(full);
    }
  };
  walk(webRoot);
  for (const file of files) {
    const rel = path.relative(webRoot, file).split(path.sep).join("/");
    const response = await fetch(`${url}${EXTENSION_URL}/${rel}`);
    const served = response.ok ? await response.text() : null;
    if (served !== fs.readFileSync(file, "utf8")) {
      throw new Error(
        `${url} does not serve this checkout (${rel} differs). ` +
        "Put this repository in the ComfyUI custom_nodes folder, or symlink it there."
      );
    }
  }
}

export async function startComfyUI() {
  const port = Number(process.env.E2E_PORT || 8199);
  const url = process.env.COMFYUI_URL || `http://127.0.0.1:${port}`;
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "cwie-e2e-"));
  const inputDir = path.join(workDir, "input");
  fs.mkdirSync(inputDir);
  fs.mkdirSync(path.join(workDir, "user"));
  const media = { ...writeMediaFixtures(inputDir), image: writeImageFixture(inputDir) };

  let child = null;
  if (!process.env.COMFYUI_URL) {
    const comfyDir = process.env.COMFYUI_DIR;
    if (!comfyDir) {
      throw new Error("Set COMFYUI_DIR to a ComfyUI checkout that has this repository in custom_nodes, or COMFYUI_URL to a running one.");
    }
    if (await isUp(url)) throw new Error(`Port ${port} is already in use; set E2E_PORT.`);
    const venvPython = path.join(comfyDir, "venv", "bin", "python");
    const python = process.env.COMFYUI_PYTHON || (fs.existsSync(venvPython) ? venvPython : "python3");
    const args = [
      "main.py", "--cpu", "--listen", "127.0.0.1", "--port", String(port),
      "--user-directory", path.join(workDir, "user"),
      "--input-directory", inputDir,
      "--output-directory", path.join(workDir, "output"),
    ];
    if (process.env.FRONTEND_VERSION) {
      args.push("--front-end-version", `Comfy-Org/ComfyUI_frontend@${process.env.FRONTEND_VERSION}`);
    }
    const logFile = path.join(workDir, "comfyui.log");
    const log = fs.openSync(logFile, "w");
    child = spawn(python, args, { cwd: comfyDir, stdio: ["ignore", log, log] });
    await waitUntilUp(url, child, logFile, 300_000);
  } else {
    // A running server keeps its own input folder, so copy the fixtures there through the upload API.
    for (const name of [media.image, media.video].filter(Boolean)) {
      const form = new FormData();
      form.append("image", new Blob([fs.readFileSync(path.join(inputDir, name))]), name);
      form.append("overwrite", "true");
      await fetch(`${url}/upload/image`, { method: "POST", body: form });
    }
  }
  await assertServesThisCheckout(url);

  return {
    url,
    workDir,
    media,
    async stop() {
      if (!child || child.exitCode !== null) return;
      child.kill("SIGTERM");
      await new Promise((resolve) => child.once("exit", resolve));
    },
  };
}
