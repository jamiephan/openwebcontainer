"""Carbon dioxide at Mauna Loa: reads co2.csv and writes a report to site/."""

from pathlib import Path

import matplotlib
import pandas as pd

matplotlib.use("svg")
import matplotlib.pyplot as plt  # noqa: E402

HERE = Path(__file__).parent
SITE = HERE / "site"
BLUE, INK, MUTED, GRID = "#257de0", "#191919", "#666666", "#e3e3e3"

plt.rcParams.update({
    "figure.figsize": (8, 3.8),
    "figure.constrained_layout.use": True,
    "svg.fonttype": "none",  # real text, in the font of the page
    "font.family": "sans-serif",
    "font.size": 11,
    "text.color": INK,
    "axes.edgecolor": GRID,
    "axes.labelcolor": MUTED,
    "axes.spines.top": False,
    "axes.spines.right": False,
    "axes.spines.left": False,
    "axes.grid": True,
    "axes.grid.axis": "y",
    "axes.axisbelow": True,
    "grid.color": GRID,
    "xtick.color": MUTED,
    "ytick.color": MUTED,
    "ytick.left": False,
})


def load():
    data = pd.read_csv(HERE / "co2.csv", comment="#")
    data["date"] = pd.to_datetime(data[["year", "month"]].assign(day=15))
    return data.set_index("date")


def trend(data):
    fig, ax = plt.subplots()
    ax.plot(data.index, data["average"], color=BLUE, alpha=0.35, linewidth=1, label="Monthly mean")
    ax.plot(data.index, data["deseasonalized"], color=BLUE, linewidth=2, label="Without the seasons")
    ax.annotate(f"{data['deseasonalized'].iloc[-1]:.0f}", (data.index[-1], data["deseasonalized"].iloc[-1]),
                xytext=(6, 0), textcoords="offset points", va="center", weight="bold")
    ax.set_ylabel("CO₂ (ppm)")
    ax.legend(frameon=False, loc="upper left")
    return fig


def growth(data):
    """How much the yearly mean rose in each decade, per year."""
    yearly = data.groupby("year")["deseasonalized"].agg(["mean", "size"]).query("size == 12")["mean"]
    rise = yearly.diff().dropna()
    rise = rise.groupby(rise.index // 10 * 10).mean()
    fig, ax = plt.subplots()
    bars = ax.bar([f"{decade}s" for decade in rise.index], rise, width=0.4, color=BLUE)
    ax.bar_label(bars, fmt="%.1f", padding=3, color=INK)
    ax.set_ylabel("Rise per year (ppm)")
    return fig, rise


def seasons(data):
    fig, ax = plt.subplots()
    swing = (data["average"] - data["deseasonalized"]).groupby(data.index.month).mean()
    ax.axhline(0, color=MUTED, linewidth=1)
    ax.plot(swing.index, swing, color=BLUE, linewidth=2, marker="o", markersize=8,
            markeredgecolor="white", markeredgewidth=2)
    ax.set_xticks(range(1, 13), ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"])
    ax.set_ylabel("Difference from trend (ppm)")
    return fig, swing


def save(fig, name):
    fig.savefig(SITE / name, transparent=True)
    plt.close(fig)


def main():
    SITE.mkdir(exist_ok=True)
    data = load()
    growing, rise = growth(data)
    seasonal, swing = seasons(data)
    save(trend(data), "trend.svg")
    save(growing, "growth.svg")
    save(seasonal, "seasons.svg")

    first, last = data.iloc[0], data.iloc[-1]
    page = (HERE / "report.html").read_text()
    for name, value in {
        "first": f"{first['deseasonalized']:.0f}",
        "first_date": f"{data.index[0]:%B %Y}",
        "last": f"{last['deseasonalized']:.0f}",
        "last_date": f"{data.index[-1]:%B %Y}",
        "early": f"{rise.iloc[0]:.1f}",
        "late": f"{rise.iloc[-1]:.1f}",
        "swing": f"{swing.max() - swing.min():.0f}",
        "table": rise.rename("Rise per year (ppm)").rename_axis("Decade").reset_index()
                     .to_html(index=False, border=0, float_format="{:.2f}".format),
        "versions": f"pandas {pd.__version__} and Matplotlib {matplotlib.__version__}",
    }.items():
        page = page.replace("{{ " + name + " }}", value)
    (SITE / "index.html").write_text(page)
    print(rise.round(2).to_string())
    print(f"\nWrote {SITE.relative_to(Path.cwd()) if SITE.is_relative_to(Path.cwd()) else SITE}/index.html")


if __name__ == "__main__":
    main()
