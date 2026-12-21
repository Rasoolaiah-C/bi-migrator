import streamlit as st
import pandas as pd

st.header("Returns")
conn = st.connection("snowflake")
returns = conn.query("""
    SELECT r.RETURN_ID, r.ORDER_ID, r.RETURN_DATE, r.RETURN_REASON, r.RETURN_AMOUNT, c.REGION
    FROM DEMO_DB.DEMO.RETURNS r JOIN DEMO_DB.DEMO.ORDER_FACT o ON r.ORDER_ID = o.ORDER_ID
    JOIN DEMO_DB.DEMO.CUSTOMER_DIM c ON o.CUSTOMER_KEY = c.CUSTOMER_KEY
""")
reason = st.multiselect("Reason", returns["RETURN_REASON"].unique())
if reason:
    returns = returns[returns["RETURN_REASON"].isin(reason)]
st.metric("Return amount", returns["RETURN_AMOUNT"].sum())
st.metric("Returns", len(returns))
by_reason = returns.groupby("RETURN_REASON", as_index=False)["RETURN_AMOUNT"].sum()
st.bar_chart(by_reason, x="RETURN_REASON", y="RETURN_AMOUNT")
monthly = returns.assign(month=returns["RETURN_DATE"].dt.to_period("M").dt.to_timestamp()).groupby(["month", "REGION"], as_index=False)["RETURN_AMOUNT"].sum()
st.line_chart(monthly, x="month", y="RETURN_AMOUNT", color="REGION")
st.dataframe(returns.query("RETURN_AMOUNT > 100"))
