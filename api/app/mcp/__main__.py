"""Ponto de entrada para execução via 'python -m app.mcp'."""

import asyncio
import sys

from app.mcp.stdio_server import run_stdio_server


def main() -> None:
    try:
        asyncio.run(run_stdio_server())
    except KeyboardInterrupt:
        sys.exit(0)


if __name__ == "__main__":
    main()

