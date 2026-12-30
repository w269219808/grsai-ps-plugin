const { app, core } = require("photoshop");
const { batchPlay } = require("photoshop").action;
const { localFileSystem, formats } = require("uxp").storage;

const ENDPOINTS = {
  global: "https://grsaiapi.com",
  cn: "https://grsai.dakka.com.cn"
};

function getBase() {
  const sel = document.getElementById("endpoint");
  const key = sel ? sel.value : "cn";
  return ENDPOINTS[key] || ENDPOINTS.cn;
}

function generateUrl() {
  return `${getBase()}/v1/api/generate`;
}

function resultUrl(id) {
  return `${getBase()}/v1/api/result?id=${encodeURIComponent(id)}`;
}

const $ = (id) => document.getElementById(id);

// 后台任务队列：[{ id, taskId, label, status, progress, error, credit }]
let queue = [];
let isPlacing = false;

function setStatus(msg, isErr = false) {
  const el = $("status");
  el.textContent = msg;
  el.className = isErr ? "err" : "";
}

function getImages() {
  return $("images").value
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// 渲染队列 UI
function renderQueue() {
  const list = $("queueList");
  list.innerHTML = "";
  for (const item of queue) {
    const div = document.createElement("div");
    div.className = "queue-item";

    const left = document.createElement("span");
    left.textContent = item.label;

    const right = document.createElement("span");
    right.className = "q-status";
    if (item.status === "running") {
      right.classList.add("running");
      right.textContent = item.progress != null ? `${item.progress}%` : "生成中…";
    } else if (item.status === "succeeded") {
      right.textContent = item.placed ? "已置入" : "已出图";
    } else if (item.status === "failed") {
      right.classList.add("failed");
      right.textContent = "失败";
      right.title = item.error || "";
    } else {
      right.textContent = item.status;
    }

    div.appendChild(left);
    div.appendChild(right);
    list.appendChild(div);
  }
}

function updateQueueItem(id, patch) {
  const item = queue.find((q) => q.id === id);
  if (!item) return;
  Object.assign(item, patch);
  renderQueue();
}

// 下载 + 置入画布（串行锁，避免 PS 冲突）
async function placeImageFromUrl(url, ext) {
  while (isPlacing) await sleep(200);
  isPlacing = true;
  try {
    const imgResp = await fetch(url);
    if (!imgResp.ok) throw new Error(`图片下载失败 ${imgResp.status}`);
    const buf = await imgResp.arrayBuffer();

    const tempFolder = await localFileSystem.getTemporaryFolder();
    const tempFile = await tempFolder.createFile(
      `grsai_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.${ext}`,
      { overwrite: true }
    );
    await tempFile.write(buf, { format: formats.binary });

    const token = await localFileSystem.createSessionToken(tempFile);

    await core.executeAsModal(async () => {
      await batchPlay(
        [
          {
            _obj: "placeEvent",
            null: { _path: token, _kind: "local" },
            freeTransformCenterState: {
              _enum: "quadCenterState",
              _value: "QCSAverage"
            },
            _options: { dialogOptions: "dontDisplay" }
          }
        ],
        {}
      );
    }, { commandName: "置入生成图片" });
  } finally {
    isPlacing = false;
  }
}

// 轮询单个任务，成功后置入
async function pollAndPlace(item, apiKey, outputFormat) {
  const start = Date.now();
  const maxWaitMs = 600000;

  try {
    while (true) {
      if (Date.now() - start > maxWaitMs) {
        throw new Error("轮询超时（超过 10 分钟）");
      }

      await sleep(2500);

      const resp = await fetch(resultUrl(item.taskId), {
        method: "GET",
        headers: { Authorization: `Bearer ${apiKey}` }
      });

      const data = await resp.json().catch(() => null);
      if (!resp.ok || !data) continue;

      if (data.status === "succeeded") {
        const url = data.results?.[0]?.url;
        if (!url) throw new Error("返回里没有图片 URL");
        updateQueueItem(item.id, { status: "succeeded", placed: false, progress: 100 });
        await placeImageFromUrl(url, (outputFormat || "png").toLowerCase());
        updateQueueItem(item.id, { placed: true });
        return data;
      }

      if (data.status === "failed" || data.status === "violation") {
        throw new Error(`${data.status}: ${data.error || "生成失败"}`);
      }

      const p = typeof data.progress === "number" ? data.progress : null;
      updateQueueItem(item.id, { status: "running", progress: p });
    }
  } catch (e) {
    updateQueueItem(item.id, { status: "failed", error: e.message || String(e) });
  }
}

// 提交一单
async function submitTask() {
  const apiKey = $("apiKey").value.trim();
  if (!apiKey) return setStatus("请先填 API Key", true);

  const prompt = $("prompt").value.trim();
  if (!prompt) return setStatus("请填写提示词", true);

  const mode = $("replyType").value;
  const outputFormat = $("outputFormat").value;

  const body = {
    model: $("model").value,
    prompt,
    images: getImages(),
    aspectRatio: $("aspectRatio").value.trim() || "auto",
    quality: $("quality").value,
    outputFormat,
    replyType: mode
  };

  const localId = `q_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`;
  const label = prompt.length > 14 ? prompt.slice(0, 14) + "…" : prompt;

  // 先塞进队列显示“提交中”
  queue.unshift({
    id: localId,
    taskId: null,
    label,
    status: "running",
    progress: null,
    placed: false,
    error: null,
    credit: null
  });
  renderQueue();

  setStatus("提交中…");

  try {
    const resp = await fetch(generateUrl(), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify(body)
    });

    const data = await resp.json().catch(() => null);
    if (!resp.ok || !data) {
      throw new Error(`接口错误 ${resp.status}: ${data?.error || "无响应"}`);
    }

    if (mode === "async" && data.status !== "succeeded") {
      const taskId = data.id;
      if (!taskId) throw new Error("未返回任务 ID");
      updateQueueItem(localId, { taskId });
      setStatus(`已提交，后台生成中（${taskId.slice(0, 8)}…），可继续提交下一个`);

      // 后台轮询，不 await，让面板立刻可继续操作
      pollAndPlace(queue.find((q) => q.id === localId), apiKey, outputFormat);
    } else if (data.status === "succeeded") {
      const url = data.results?.[0]?.url;
      if (!url) throw new Error("返回里没有图片 URL");
      updateQueueItem(localId, { status: "succeeded", progress: 100 });
      await placeImageFromUrl(url, (outputFormat || "png").toLowerCase());
      updateQueueItem(localId, { placed: true });
      setStatus(`完成，消耗 ${data.usage?.credits ?? "?"} 积分`);
    } else {
      throw new Error(`生成失败: ${data.status} ${data.error || ""}`);
    }
  } catch (e) {
    updateQueueItem(localId, { status: "failed", error: e.message || String(e) });
    setStatus(`提交失败: ${e.message || e}`, true);
  }
}

document.addEventListener("DOMContentLoaded", () => {
  const savedKey = localStorage.getItem("grsai_apiKey");
  if (savedKey) $("apiKey").value = savedKey;
  $("apiKey").addEventListener("change", (e) => {
    localStorage.setItem("grsai_apiKey", e.target.value.trim());
  });

  const savedMode = localStorage.getItem("grsai_replyType");
  if (savedMode) $("replyType").value = savedMode;
  $("replyType").addEventListener("change", (e) => {
    localStorage.setItem("grsai_replyType", e.target.value);
  });

  $("genBtn").addEventListener("click", submitTask);
});