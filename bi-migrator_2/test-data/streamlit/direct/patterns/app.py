# Patterns the direct reader handles: query parameters, np.where, Altair aggregates, value_counts,
# running totals, histograms and Snowpark filters.
import numpy as np
import pandas as pd
import altair as alt
import plotly.express as px
import streamlit as st
from snowflake.snowpark.context import get_active_session

st.set_page_config(page_title="Patterns")
conn = st.connection("snowflake")

region = st.sidebar.selectbox("Region", ["West", "East", "North"])
sales = conn.query(
    "SELECT ORDER_ID, ORDER_DATE, REGION, CHANNEL, AMOUNT, DISCOUNT FROM DEMO_DB.DEMO.SALES WHERE REGION = :region",
    params={"region": region},
)
sales["NET"] = sales["AMOUNT"] - sales["DISCOUNT"].fillna(0)
sales["SIZE_BAND"] = np.where(sales["AMOUNT"] >= 1000, "Large", "Small")
sales["CHANNEL_UP"] = sales["CHANNEL"].str.upper()

st.title("Patterns")
st.metric("Net sales", f"${sales['NET'].sum():,.0f}")
st.metric("Large share", f"{(sales['SIZE_BAND'] == 'Large').mean():.1%}")

monthly = sales.groupby(pd.Grouper(key="ORDER_DATE", freq="MS"))["NET"].sum().reset_index()
monthly["running"] = monthly["NET"].cumsum()
st.line_chart(monthly, x="ORDER_DATE", y="running")

counts = sales["CHANNEL"].value_counts().reset_index()
st.bar_chart(counts, x="CHANNEL", y="count")

chart = alt.Chart(sales).mark_bar().encode(x="REGION:N", y="sum(NET):Q")
st.altair_chart(chart)

st.plotly_chart(px.histogram(sales, x="AMOUNT", nbins=20, title="Order sizes"))

session = get_active_session()
big = session.table("DEMO_DB.DEMO.SALES").filter("AMOUNT > 500 AND CHANNEL = 'WEB'").to_pandas()
st.metric("Big web orders", len(big))
