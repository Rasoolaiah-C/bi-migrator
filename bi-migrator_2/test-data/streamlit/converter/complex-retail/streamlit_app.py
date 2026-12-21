# Complex Retail — worst-case Streamlit app for converter audits
import os
import pandas as pd
import plotly.express as px
import altair as alt
import streamlit as st

st.set_page_config(page_title="Complex Retail", layout="wide")
conn = st.connection("snowflake")


@st.cache_data(ttl=600)
def load_orders():
    with open(os.path.join(os.path.dirname(__file__), "sql", "orders.sql")) as fh:
        return conn.query(fh.read())


@st.cache_data
def load_targets():
    return conn.query("SELECT REGION, YEAR, TARGET_REVENUE FROM DEMO_DB.DEMO.REGIONAL_TARGETS")


orders = load_orders()
targets = load_targets()
orders["ORDER_MONTH"] = orders["ORDER_DATE"].dt.to_period("M").dt.to_timestamp()
orders["IS_BIG"] = orders["NET_REVENUE"] >= 500

st.sidebar.header("Filters")
regions = st.sidebar.multiselect("Region", sorted(orders["REGION"].dropna().unique()), default=["West", "East"])
category = st.sidebar.selectbox("Category", ["All"] + sorted(orders["CATEGORY"].dropna().unique()))
date_range = st.sidebar.date_input("Order window", (orders["ORDER_DATE"].min(), orders["ORDER_DATE"].max()))
min_rev = st.sidebar.slider("Minimum revenue", 0, 5000, 100)
search = st.sidebar.text_input("Product contains")
show_big = st.sidebar.checkbox("Big orders only")

df = orders[orders["REGION"].isin(regions)]
if category != "All":
    df = df[df["CATEGORY"] == category]
df = df[(df["ORDER_DATE"] >= pd.Timestamp(date_range[0])) & (df["ORDER_DATE"] <= pd.Timestamp(date_range[1]))]
df = df[df["NET_REVENUE"] >= min_rev]
if search:
    df = df[df["PRODUCT_NAME"].str.contains(search, case=False)]
if show_big:
    df = df[df["IS_BIG"]]
st.session_state["df"] = df

st.title("Complex Retail")
st.markdown("Net of returns, **completed** orders only.")

k1, k2, k3, k4 = st.columns(4)
k1.metric("Net revenue", df["NET_REVENUE"].sum(), delta=df["NET_REVENUE"].sum() - orders["NET_REVENUE"].sum())
k2.metric("Orders", df["ORDER_ID"].nunique())
k3.metric("Avg order value", df["NET_REVENUE"].sum() / max(df["ORDER_ID"].nunique(), 1))
k4.metric("Margin %", df["GROSS_PROFIT"].sum() / df["NET_REVENUE"].sum())

tab_trend, tab_mix, tab_detail = st.tabs(["Trend", "Mix", "Detail"])
with tab_trend:
    monthly = df.groupby(["ORDER_MONTH", "ORDER_CHANNEL"], as_index=False).agg(revenue=("NET_REVENUE", "sum"), profit=("GROSS_PROFIT", "sum"), orders=("ORDER_ID", "nunique"))
    st.line_chart(monthly, x="ORDER_MONTH", y="revenue", color="ORDER_CHANNEL")
    st.area_chart(monthly, x="ORDER_MONTH", y=["revenue", "profit"])
    fig = px.bar(monthly, x="ORDER_MONTH", y="orders", color="ORDER_CHANNEL", barmode="stack", title="Orders by month and channel")
    st.plotly_chart(fig, use_container_width=True)
    weekly = df.groupby(df["ORDER_DATE"].dt.to_period("W").dt.start_time)["NET_REVENUE"].sum().reset_index()
    st.bar_chart(weekly, x="ORDER_DATE", y="NET_REVENUE")
with tab_mix:
    by_cat = df.groupby("CATEGORY")["NET_REVENUE"].sum().reset_index().sort_values("NET_REVENUE", ascending=False)
    st.bar_chart(by_cat, x="CATEGORY", y="NET_REVENUE", horizontal=True)
    seg = df.groupby("SEGMENT", as_index=False)["NET_REVENUE"].sum()
    st.plotly_chart(px.pie(seg, names="SEGMENT", values="NET_REVENUE", hole=0.4))
    top = df.groupby(["PRODUCT_NAME", "CATEGORY"], as_index=False).agg(revenue=("NET_REVENUE", "sum"), units=("QUANTITY_ORDERED", "sum")).nlargest(25, "revenue")
    st.dataframe(top, use_container_width=True, hide_index=True)
    st.scatter_chart(top, x="units", y="revenue", color="CATEGORY", size="revenue")
    heat = df.pivot_table(index="REGION", columns="ORDER_CHANNEL", values="ORDER_ID", aggfunc="nunique")
    st.dataframe(heat)
    region_target = df.groupby("REGION", as_index=False)["NET_REVENUE"].sum().merge(targets[targets["YEAR"] == 2025], on="REGION", how="left")
    region_target["attainment"] = region_target["NET_REVENUE"] / region_target["TARGET_REVENUE"]
    st.bar_chart(region_target, x="REGION", y=["NET_REVENUE", "TARGET_REVENUE"])
    chart = alt.Chart(by_cat).mark_bar().encode(x="CATEGORY", y="NET_REVENUE")
    st.altair_chart(chart, use_container_width=True)
with tab_detail:
    st.subheader("Order lines")
    st.dataframe(df[["ORDER_ID", "ORDER_DATE", "REGION", "PRODUCT_NAME", "NET_REVENUE", "SHIP_LAG"]].sort_values("ORDER_DATE", ascending=False).head(500))
    lag = df.groupby("REGION", as_index=False).agg(avg_lag=("SHIP_LAG", "mean"), max_lag=("SHIP_LAG", "max"))
    st.dataframe(lag)
    st.download_button("Download CSV", df.to_csv(index=False), "orders.csv")
    st.map(df.rename(columns={"LAT": "lat", "LON": "lon"}))
