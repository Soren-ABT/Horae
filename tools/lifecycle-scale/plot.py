"""Render recorded L5 scale measurements; never run a benchmark or mutate a database."""
import argparse
import csv
import json
from pathlib import Path
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib.ticker import ScalarFormatter


def cases(scenario, mode):
    return {item["name"]: item for item in scenario[mode]["cases"]}


def summary(report, label):
    rows = []
    for scenario in report["scenarios"]:
        clean, measured = cases(scenario, "clean"), cases(scenario, "structure")
        metadata = [row["metrics"]["sendToHandlerMs"] for row in scenario["structure"]["burst"][1:]]
        for name, value in clean.items():
            structural = measured[name]["work"]
            rows.append({
                "version": label, "axis": scenario["seed"]["axis"], "size": scenario["seed"]["size"],
                "api": name, "clean_p95_ms": value["p95Ms"], "clean_median_ms": value["medianMs"],
                "json_utf8_response_bytes": value["bytes"][0]["jsonUtf8ResponseBytes"],
                "v8_serialized_response_bytes": value["bytes"][0]["v8SerializedResponseBytes"],
                "decoded_json_values": structural["jsonParses"][0],
                "decoded_json_input_bytes": structural["jsonInputBytes"][0],
                "sql_returned_rows": structural["nativeRows"][0],
                "max_native_all_batch_rows": structural["maxNativeBatchRows"][0],
                "instrumented_sql_native_p95_ms": structural["sqlNative"]["p95Ms"],
                "instrumented_metadata_send_to_handler_max_ms": max(metadata),
                "worker_idle_heap_bytes": scenario["structure"]["after"]["after"]["heapUsed"],
                "process_rss_bytes": scenario["structure"]["after"]["after"]["rss"],
                "forced_worker_gc": scenario["structure"]["after"]["forcedGc"],
            })
    return rows


def draw(rows, output, files):
    plt.rcParams.update({"font.family": "DejaVu Sans", "font.size": 9, "axes.spines.top": False,
                         "axes.spines.right": False, "svg.fonttype": "none"})
    figure, axes = plt.subplots(2, 3, figsize=(14, 8))
    columns = [
        ("clean_p95_ms", "Real user DTO RPC p95", "ms", True),
        ("decoded_json_values", "Decoded JSON values per DTO", "values", True),
        ("instrumented_metadata_send_to_handler_max_ms", "Queued info: send to handler", "ms (instrumented)", True),
        ("json_utf8_response_bytes", "User DTO response payload", "KiB (JSON UTF-8)", False),
        ("worker_idle_heap_bytes", "Idle Worker isolate heap", "MiB", False),
        ("process_rss_bytes", "Whole measuring process RSS", "MiB (includes seed allocator)", False),
    ]
    colors = {"archive-growth": "#245a81", "local-history": "#b45330"}
    for axis, (field, title, unit, logarithmic) in zip(axes.flat, columns):
        for version in dict.fromkeys(row["version"] for row in rows):
            for growth in colors:
                selected = sorted([row for row in rows if row["api"] == "userTaskLatest" and
                                   row["version"] == version and row["axis"] == growth], key=lambda row: row["size"])
                divisor = 1024 if field == "json_utf8_response_bytes" else 1024**2 if field.endswith("_bytes") else 1
                axis.plot([row["size"] for row in selected], [row[field]/divisor for row in selected],
                          marker="o", linewidth=1.8, color=colors[growth],
                          linestyle="--" if version == "before" else "-", label=f"{growth}: {version}")
        axis.set_xscale("log")
        axis.set_xticks(sorted({row["size"] for row in rows}))
        axis.xaxis.set_major_formatter(ScalarFormatter())
        if logarithmic:
            axis.set_yscale("log")
        else:
            axis.set_ylim(bottom=0)
        axis.set_title(title, loc="left", fontweight="bold")
        axis.set_xlabel("seed history size")
        axis.set_ylabel(unit)
        axis.grid(alpha=.2)
    handles, labels = axes[0, 0].get_legend_handles_labels()
    figure.legend(handles, labels, loc="upper center", ncol=2, frameon=False, bbox_to_anchor=(.5, .98))
    figure.text(.05, .015, "Exclusive windows; 35 clean samples/API. Structure and queue probes are separate. "
                "Fixed shared CAS payloads; no absolute SLO or real-model quality claim.\n" + ", ".join(files), fontsize=8, color="#444444")
    figure.tight_layout(rect=(0, .065, 1, .92))
    figure.savefig(str(output)+".svg", bbox_inches="tight")
    figure.savefig(str(output)+".png", dpi=180, bbox_inches="tight")
    plt.close(figure)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--before", required=True, type=Path)
    parser.add_argument("--after", type=Path)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    inputs = [("before", args.before)] + ([("after", args.after)] if args.after else [])
    rows = []
    for label, file in inputs:
        report = json.loads(file.read_text(encoding="utf-8"))
        if report["status"] != "passed" or report["settings"]["smoke"]:
            raise ValueError("Only a completed formal baseline can be plotted")
        rows.extend(summary(report, label))
    args.output.parent.mkdir(parents=True, exist_ok=True)
    with Path(str(args.output)+".csv").open("w", encoding="utf-8", newline="") as handle:
        writer = csv.DictWriter(handle, fieldnames=list(rows[0]))
        writer.writeheader()
        writer.writerows(rows)
    draw(rows, args.output, [file.name for _, file in inputs])
    print(json.dumps({"rows": len(rows), "svg": str(args.output)+".svg", "png": str(args.output)+".png"}))


if __name__ == "__main__":
    main()
