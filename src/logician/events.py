"""Machine-readable output without terminal dependencies."""

import json


class JsonlDisplay:
    @staticmethod
    def emit(event, **data):
        print(json.dumps({"version": 1, "type": event, **data}, ensure_ascii=False), flush=True)

    def close(self):
        pass
