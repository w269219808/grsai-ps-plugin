const { app, core } = require("photoshop");
const { batchPlay } = require("photoshop").action;
const { localFileSystem, formats } = require("uxp").storage;

const ENDPOINTS = {
  global: "https://grsaiapi.com/v1/api/generate",
  cn: "https://grsai.dakka.com.cn/v1/api/generate"
};

// 先用国内节点，如果 Key 是全球节点的，改成 ENDPOINTS.global
const ENDPOINT = ENDPOINTS.cn;

const $ = (id) => document.getElementById(id);

function setStatus(msg, isErr = false) {
  const el = $("status");
  el.textContent = msg;
  el.className = isErr ? "err" : "";
}

function setBusy(busy) {
  $("genBtn").disabled = busy;
  $("genBtn").textContent = busy ? "生成中…" : "生成并置入画布";
}

function getImages() {
  return $("images").value
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
}

async function generate() {
  const apiKey = $("apiKey").value.trim();
  if (!apiKey) return setStatus("请先填 API Key", true);

  const prompt = $("prompt").value.trim();
  if (!prompt) return setStatus("请填写提示词", true);

  const body = {
    model: $("model").value,
    prompt,
    images: getImages(),
    aspectRatio: $("aspectRatio").value.trim() || "1024x1024",
    quality: $("quality").value,
    outputFormat: $("outputFormat").value,
    replyType: "json"
  };

  setBusy(true);
  setStatus("请求中…");

  try {
    // 1. 调生成接口
    const resp = await fetch(ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify(body)
    });

    const data = await resp.json().catch(() => null);
    if (!resp.ok || !data) {
      return setStatus(`接口错误 ${resp.status}: ${data?.error || "无响应"}`, true);
    }
    if (data.status !== "succeeded") {
      return setStatus(`生成失败: ${data.status} ${data.error || ""}`, true);
    }

    const url = data.results?.[0]?.url;
    if (!url) return setStatus("返回里没有图片 URL", true);

    // 2. 下载图片
    setStatus("下载图片…");
    const imgResp = await fetch(url);
    if (!imgResp.ok) return setStatus(`图片下载失败 ${imgResp.status}`, true);
    const buf = await imgResp.arrayBuffer();

    // 3. 写入 UXP 临时文件夹
    setStatus("写入临时文件…");
    const tempFolder = await localFileSystem.getTemporaryFolder();
    const ext = (data.outputFormat || "png").toLowerCase();
    const tempFile = await tempFolder.createFile(`grsai_${Date.now()}.${ext}`, {
      overwrite: true
    });
    await tempFile.write(buf, { format: formats.binary });

    // 4. 生成 session token，置入画布
    setStatus("置入画布…");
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

    setStatus(`完成，消耗 ${data.usage?.credits ?? "?"} 积分`);
  } catch (e) {
    setStatus(`异常: ${e.message || e}`, true);
  } finally {
    setBusy(false);
  }
}

document.addEventListener("DOMContentLoaded", () => {
  const saved = localStorage.getItem("grsai_apiKey");
  if (saved) $("apiKey").value = saved;
  $("apiKey").addEventListener("change", (e) => {
    localStorage.setItem("grsai_apiKey", e.target.value.trim());
  });

  $("genBtn").addEventListener("click", generate);
});