# Stash · AI 相似检测组件（imagededup worker）

相似图弹窗里的 **AI 特征** 模式依赖这个独立 worker：用 `imagededup` 的 CNN（MobileNetV3-Small，PyTorch CPU）
提取每张图的 576 维特征，主进程再按余弦相似度做锚点聚类。

- 安装包**不内嵌**它，首次切到「AI 特征」时按需下载：
  `https://github.com/Zizzp0318/Stash/releases/download/sim-worker-v1/stash-similar-worker-v1.zip`
- 下载后在主进程校验 SHA-256（见 `electron/services/similar-cnn.ts` 的 `WORKER_SHA256`），解压到
  `%APPDATA%/Stash/similar-worker/`；也支持在弹窗里从本地 zip 安装。
- 预发布（pre-release）标签 `sim-worker-v1` 不参与应用「检查更新」的 latest。

## 协议

主进程调用：

```
stash-similar-worker.exe --input <归一化图片目录> --out <输出前缀>
```

输入目录里是主进程用 sharp 统一生成的 256×256 白底 JPEG（`0.jpg`, `1.jpg`, ...）。

输出：

- `<out>.json`：`{ "model": "mobilenet_v3_small", "dim": 576, "order": ["0.jpg", ...], "failed": [...] }`
- `<out>.bin`：按 `order` 顺序紧密排列的 float32 little-endian 向量
- stdout：`@@PROGRESS {"done":32,"total":100}`（主进程只解析这种行）

模型权重缓存在组件目录的 `torch-cache/hub/checkpoints/mobilenet_v3_small-047dcff4.pth`（随包附带，离线可用）。

## 重新构建（Windows x64）

```bash
# Python 3.12（imagededup 0.3.3.post2 有 cp312 win_amd64 预编译 wheel）
python -m venv .venv-worker
.venv-worker/Scripts/python -m pip install torch==2.16.0 torchvision==0.29.2 pillow numpy \
  imagededup==0.3.3.post2 pyinstaller

.venv-worker/Scripts/python -m PyInstaller --noconfirm --clean --onedir \
  --name stash-similar-worker --distpath dist --workpath build --specpath . \
  --hidden-import imagededup.methods \
  --hidden-import torchvision._C_stable --hidden-import torchvision.image_stable \
  --collect-data imagededup --collect-data torchvision --collect-binaries torchvision \
  --exclude-module tkinter worker.py

# 放入模型权重与版本标记
mkdir -p dist/stash-similar-worker/torch-cache/hub/checkpoints
# 首次运行 worker 会自动下载权重到 TORCH_HOME；把它拷进上面的 checkpoints 目录
printf '{"version":"1.0.0","model":"imagededup-mobilenet_v3_small"}\n' > dist/stash-similar-worker/worker.json

# 打包 zip（根目录直接是 exe / _internal / torch-cache / worker.json），更新 similar-cnn.ts 里的 SHA-256
```

注意：`torchvision._C_stable` / `image_stable` 与 `--collect-binaries torchvision` 必须带上，
否则打包后会报 `operator torchvision::nms does not exist`。
