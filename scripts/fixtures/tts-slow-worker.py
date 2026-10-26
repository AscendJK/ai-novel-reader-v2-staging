# T3 探针专用：假慢启动的 worker（真 Python 进程、协议同 tts-worker.py，但不加载 925MB 模型）。
# 启动后先拖 SLOW_START_SECONDS 才回 ready；收到 generate 请求照协议回 result。
# 用途：钉 R6G-03「gen 计时从写 stdin 起跳」——genTimeoutMs 远小于启动窗时，
#   修法（写 stdin 才 arm）请求活到 ready 之后正常收 result；
#   旧形状（入队即 arm）在启动窗内就被「推理超时」踢死。
# 只回显文本，不产真音频：探针判的是「请求没被踢死」，不是音频内容。
import json
import sys
import time

SLOW_START_SECONDS = 5.0

def emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()

def main():
    # argv: worker.py <modelCache> <threads>（与真 worker 同签名，探针传占位值）
    time.sleep(SLOW_START_SECONDS)
    emit({"type": "ready", "numSpeakers": 53})
    # 协议对齐真 tts-worker.py：**每一行都当 generate**（真协议没有 type 字段，
    # 按 text/sid/speed 读）。2026-10-26 实测：按 type==="generate" 判会静默吞掉
    # lib 发的行（lib 写的 JSON 只有 id/text/sid/speed）⇒ result 永不回。
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except Exception:
            continue
        if isinstance(msg, dict) and isinstance(msg.get("id"), int):
            emit({
                "type": "result",
                "id": msg.get("id"),
                "wavBase64": "QUFBQQ==",
                "sampleRate": 24000,
            })

if __name__ == "__main__":
    main()
