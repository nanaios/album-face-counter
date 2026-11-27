"""album-face-counter: 画像から顔を検出して番号を付け、人物ごとに分類するローカルアプリ。"""

__version__ = "0.2.0"


def main() -> None:
    from .cli import main as _main

    _main()
