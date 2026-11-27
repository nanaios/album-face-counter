"""起動コマンド： uv run album-face-counter"""

from __future__ import annotations

import argparse
import socket
import sys
import threading
import webbrowser

from . import __version__, models


def _free_port(host: str, preferred: int) -> int:
    for port in [preferred, *range(preferred + 1, preferred + 20)]:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            try:
                s.bind((host, port))
                return port
            except OSError:
                continue
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind((host, 0))
        return s.getsockname()[1]


def _download_with_log(keys: list[str]) -> None:
    def prog(key: str, done: int, total: int, speed: float) -> None:
        pct = done * 100 // max(1, total)
        print(f"\r  {models.MODELS[key].label}: {pct:3d}% ({done / 1e6:.0f}/{total / 1e6:.0f} MB, {speed / 1e6:.1f} MB/s)",
              end="", flush=True)

    todo = models.missing(keys)
    if not todo:
        print("モデルはすべてそろっています。")
        return
    for key in todo:
        models.download(key, prog)
        print()
    print("ダウンロード完了。")


def main(argv: list[str] | None = None) -> None:
    p = argparse.ArgumentParser(prog="album-face-counter",
                                description="画像から顔を検出して番号を付け、人物ごとに分類するローカルアプリ")
    p.add_argument("--host", default="127.0.0.1", help="待ち受けるアドレス（既定: 127.0.0.1 = このPCだけ）")
    p.add_argument("--port", type=int, default=8765, help="ポート番号（使用中なら空いている番号を自動で選択）")
    p.add_argument("--no-browser", action="store_true", help="起動時にブラウザを開かない")
    p.add_argument("--download-models", nargs="?", const="default", choices=["default", "all"],
                   help="モデルをダウンロードして終了（default=おすすめ設定の分だけ、all=選べるモデルすべて）")
    p.add_argument("--check-models", action="store_true", help="保存済みモデルのチェックサムを確認して終了")
    p.add_argument("--version", action="version", version=f"%(prog)s {__version__}")
    args = p.parse_args(argv)

    if args.download_models:
        print(f"モデルの保存先: {models.model_dir()}")
        keys = list(models.MODELS) if args.download_models == "all" else \
            models.needed(models.DEFAULT_DETECTOR, models.DEFAULT_RECOGNIZER)
        _download_with_log(keys)
        return
    if args.check_models:
        res = models.verify()
        for k, ok in res.items():
            print(f"  {models.MODELS[k].label}: {'OK' if ok else '未取得または破損'}")
        sys.exit(0 if all(res.values()) else 1)

    import uvicorn

    from .server import app

    port = _free_port(args.host, args.port)
    url = f"http://{'127.0.0.1' if args.host in ('0.0.0.0', '::') else args.host}:{port}/"
    print(f"album-face-counter {__version__}")
    print(f"  画面: {url}")
    print(f"  モデルの保存先: {models.model_dir()}")
    if models.missing():
        print("  ※初回はモデル（約370MB）を自動でダウンロードします。")
    print("  終了するときはこのウィンドウで Ctrl+C")
    if not args.no_browser:
        threading.Timer(1.2, lambda: webbrowser.open(url)).start()
    uvicorn.run(app, host=args.host, port=port, log_level="warning")


if __name__ == "__main__":
    main()
