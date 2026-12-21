import streamlit as st
import plotly.express as px

conn = st.connection("warehouse", type="sql")


@st.cache_data
def load_orders():
    return conn.query(
        """
        SELECT o.id AS order_id, o.region, o.channel, o.amount, o.created_at
        FROM orders o
        """
    )


df = load_orders()
regions = sorted(df["region"].dropna().unique().tolist())
picked = st.sidebar.multiselect("Region", regions, default=regions)
view = df[df["region"].isin(picked)]

st.title("E2E Sales")
total = view["amount"].sum()
orders = view["order_id"].nunique()
avg = view["amount"].mean()
c1, c2, c3 = st.columns(3)
c1.metric("Total", f"${total:,.0f}")
c2.metric("Orders", f"{orders:,}")
c3.metric("Average", f"{avg:,.2f}")

st.subheader("By Region")
by_region = view.groupby("region", as_index=False).agg(amount=("amount", "sum"), orders=("order_id", "nunique"))
st.bar_chart(by_region, x="region", y="amount")

st.subheader("Monthly")
monthly = (
    view.assign(month=view["created_at"].dt.to_period("M").dt.to_timestamp())
    .groupby("month", as_index=False)
    .agg(avg_amount=("amount", "mean"))
)
st.line_chart(monthly, x="month", y="avg_amount")

fig = px.pie(view, names="channel", values="amount", title="Channel Share")
st.plotly_chart(fig)

st.subheader("Channel by Region")
st.bar_chart(view, x="channel", y="amount", color="region")

big = view[view["amount"] > 100]
st.dataframe(big)
