#!/usr/bin/env python3
"""Build mock data for the prototypes from the owner's real local tokscale output.

Read-only. Commands used (all with --offline --no-spinner):
  tokscale graph --since <today-83d>               -> daily per client/model tokens (12 weeks)
  tokscale hourly --today --json -c <clients>      -> today's hourly split per agent
"""
import collections, datetime, json, subprocess, pathlib

AGENTS = [
    ("codex", "Codex", ["codex"]),
    ("claude", "Claude Code", ["claude"]),
    ("antigravity", "Antigravity", ["antigravity", "antigravity-cli", "antigravity-extension"]),
    ("devin", "Devin CLI", ["devin-cli"]),
]
CLIENT_TO_AGENT = {c: a for a, _, cs in AGENTS for c in cs}
KEYS = ["input", "output", "cacheRead", "cacheWrite", "reasoning"]
DAYS = 84

def run(*args):
    out = subprocess.check_output(["tokscale", *args, "--offline", "--no-spinner"], stderr=subprocess.DEVNULL)
    return json.loads(out)

today = datetime.date.today()
start = today - datetime.timedelta(days=DAYS - 1)
graph = run("graph", "--since", start.isoformat())
dates = [(start + datetime.timedelta(days=i)).isoformat() for i in range(DAYS)]
idx = {d: i for i, d in enumerate(dates)}

series = {a: [[0] * 6 for _ in dates] for a, _, _ in AGENTS}
model_day = {a: collections.defaultdict(lambda: [[0] * 6 for _ in dates]) for a, _, _ in AGENTS}
for day in graph["contributions"]:
    i = idx.get(day["date"])
    if i is None:
        continue
    for row in day.get("clients", []):
        a = CLIENT_TO_AGENT.get(row["client"])
        if not a:
            continue
        vals = [row["tokens"].get(k, 0) for k in KEYS] + [row.get("messages", 0)]
        for j, v in enumerate(vals):
            series[a][i][j] += v
            model_day[a][row["modelId"]][i][j] += v

def model_totals(span):
    res = {}
    for a, _, _ in AGENTS:
        rows = []
        for m, arr in model_day[a].items():
            t = [sum(arr[i][j] for i in range(DAYS - span, DAYS)) for j in range(6)]
            if sum(t[:5]) > 0:
                rows.append([m] + t)
        rows.sort(key=lambda r: -sum(r[1:6]))
        res[a] = rows
    return res

hourly = {}
for a, _, cs in AGENTS:
    h = [[0] * 6 for _ in range(24)]
    for e in run("hourly", "--today", "--json", "-c", ",".join(cs)).get("entries", []):
        hr = int(e["hour"][11:13])
        for j, k in enumerate(KEYS):
            h[hr][j] += e.get(k, 0) or 0
        h[hr][5] += e.get("messageCount", 0)
    hourly[a] = h

data = {
    "generatedAt": datetime.datetime.now().isoformat(timespec="minutes"),
    "source": "tokscale graph --since %s --offline; tokscale hourly --today --json -c <clients> --offline" % start.isoformat(),
    "fields": KEYS + ["messages"],
    "agents": [{"id": a, "name": n, "clients": cs} for a, n, cs in AGENTS],
    "dates": dates,
    "daily": series,
    "hourly": hourly,
    "models": {"today": model_totals(1), "7d": model_totals(7), "30d": model_totals(30), "56d": model_totals(56), "84d": model_totals(84)},
}
out = pathlib.Path(__file__).with_name("data.json")
out.write_text(json.dumps(data, separators=(",", ":")))
print(out, out.stat().st_size, "bytes")
for a, n, _ in AGENTS:
    w = [sum(series[a][i][j] for i in range(DAYS - 7, DAYS)) for j in range(6)]
    print(f"{n:12s} 7d total={sum(w[:5]):>12,} cacheRead={w[2]:>12,} msgs={w[5]}")
