"""Run the A-share daily candle CLI from the platform root."""

from pathlib import Path
import sys


if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "a-share-intel"))
    from backend.data_fetcher import main

    raise SystemExit(main())
