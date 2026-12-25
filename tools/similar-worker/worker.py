"""
Stash · AI 相似检测 worker（imagededup CNN 特征提取）。

由 Electron 主进程按需调用：
  stash-similar-worker.exe --input <归一化图片目录> --out <输出前缀>

输入目录里是主进程用 sharp 统一生成的 256×256 白底 JPEG（文件名 = 序号）。
worker 用 imagededup 的 CNN（MobileNetV3-Small，去掉分类头取全局平均池化特征）
逐批提取特征向量，输出：
  <out>.json  {"model","dim","order":["0.jpg",...],"failed":["3.jpg",...]}
  <out>.bin   按 order 顺序排列的 float32 little-endian 向量
进度以 `@@PROGRESS {"done":n,"total":N}` 行写到 stdout（主进程解析）。
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import numpy as np
import torch
from imagededup.methods import CNN
from imagededup.utils.image_utils import load_image

BATCH_SIZE = 32
IMG_EXTS = {".jpg", ".jpeg", ".png", ".webp", ".bmp"}


def emit(msg: str) -> None:
    print(msg, flush=True)


def progress(done: int, total: int) -> None:
    emit("@@PROGRESS " + json.dumps({"done": int(done), "total": int(total)}, separators=(",", ":")))


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--input", required=True)
    ap.add_argument("--out", required=True)
    args = ap.parse_args()

    input_dir = Path(args.input)
    out_prefix = Path(args.out)
    if not input_dir.is_dir():
        print(f"input dir not found: {input_dir}", file=sys.stderr)
        return 2

    files = [p for p in input_dir.iterdir() if p.is_file() and p.suffix.lower() in IMG_EXTS]
    files.sort(key=lambda p: (0, int(p.stem)) if p.stem.isdigit() else (1, p.name))
    total = len(files)

    # 用 imagededup 的 CNN 类：默认 MobileNetV3-Small 特征（去掉分类头）
    cnn = CNN(verbose=False)
    # CPU 推理：关掉梯度；线程数跟随 PyTorch 默认
    torch.set_grad_enabled(False)
    cnn.model.eval()

    order: list[str] = []
    vectors: list[np.ndarray] = []
    failed: list[str] = []
    dim = 0
    done = 0
    progress(0, total)

    for start in range(0, total, BATCH_SIZE):
        batch = files[start : start + BATCH_SIZE]
        tensors = []
        names: list[str] = []
        for f in batch:
            try:
                arr = load_image(image_file=f, target_size=None, grayscale=False)
                if arr is None:
                    failed.append(f.name)
                    continue
                tensors.append(cnn.apply_preprocess(arr))
                names.append(f.name)
            except Exception as exc:  # noqa: BLE001 - 单张失败不拖垮整批
                failed.append(f.name)
                print(f"skip {f.name}: {exc}", file=sys.stderr)
        if tensors:
            ims = torch.stack(tensors).to(cnn.device)
            with torch.no_grad():
                feats = cnn.model(ims).detach().cpu().numpy().astype(np.float32)
            for name, vec in zip(names, feats):
                order.append(name)
                vectors.append(vec)
                dim = int(vec.shape[0])
        done += len(batch)
        progress(done, total)

    if vectors:
        mat = np.stack(vectors).astype("<f4", copy=False)
        mat.tofile(str(out_prefix) + ".bin")
    else:
        open(str(out_prefix) + ".bin", "wb").close()

    meta = {
        "model": getattr(cnn.model_config, "name", "mobilenet_v3_small"),
        "dim": dim,
        "order": order,
        "failed": failed,
    }
    with open(str(out_prefix) + ".json", "w", encoding="utf-8") as fh:
        json.dump(meta, fh, ensure_ascii=False)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:  # noqa: BLE001
        print(f"worker fatal: {exc}", file=sys.stderr)
        sys.exit(1)
