from pathlib import Path

import altair as alt
import pandas as pd
import streamlit as st

COLORS = {"Adelie": "#e76624", "Chinstrap": "#338ced", "Gentoo": "#00a888"}
MEASURES = {
    "Bill length (mm)": "bill_length_mm",
    "Bill depth (mm)": "bill_depth_mm",
    "Flipper length (mm)": "flipper_length_mm",
    "Body mass (g)": "body_mass_g",
}

st.set_page_config(page_title="Penguins", page_icon=":material/monitoring:", layout="wide")


@st.cache_data
def load():
    return pd.read_csv(Path(__file__).with_name("penguins.csv")).dropna()


penguins = load()

st.title("Palmer penguins")
st.caption(f"Three species, measured near Palmer Station in Antarctica. Streamlit {st.__version__}.")

with st.sidebar:
    species = st.multiselect("Species", list(COLORS), default=list(COLORS))
    islands = st.multiselect("Island", sorted(penguins["island"].unique()), placeholder="All islands")
    x = st.selectbox("Horizontal axis", list(MEASURES), index=2)
    y = st.selectbox("Vertical axis", list(MEASURES), index=0)

chosen = penguins[penguins["species"].isin(species)]
if islands:
    chosen = chosen[chosen["island"].isin(islands)]
if chosen.empty:
    st.info("No penguins match. Choose at least one species.")
    st.stop()

count, mass, flipper = st.columns(3)
count.metric("Penguins", len(chosen))
mass.metric("Mean body mass", f"{chosen['body_mass_g'].mean() / 1000:.2f} kg")
flipper.metric("Mean flipper length", f"{chosen['flipper_length_mm'].mean():.0f} mm")

chart = (
    alt.Chart(chosen)
    .mark_circle(size=70)
    .encode(
        x=alt.X(MEASURES[x], title=x, scale=alt.Scale(zero=False)),
        y=alt.Y(MEASURES[y], title=y, scale=alt.Scale(zero=False)),
        # A fixed color for each species, also when others are left out
        color=alt.Color("species", title=None, scale=alt.Scale(domain=list(COLORS), range=list(COLORS.values()))),
        tooltip=["species", "island", "sex", MEASURES[x], MEASURES[y]],
    )
    .properties(height=420)
)
st.altair_chart(chart)

with st.expander("Data"):
    st.dataframe(chosen, hide_index=True)
