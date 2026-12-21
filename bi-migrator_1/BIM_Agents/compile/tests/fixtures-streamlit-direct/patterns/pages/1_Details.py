import streamlit as st

conn = st.connection("snowflake")
year = st.slider("Year", 2020, 2025, 2024)
orders = conn.query(f"SELECT ORDER_ID, ORDER_YEAR, AMOUNT FROM DEMO_DB.DEMO.ORDERS WHERE ORDER_YEAR = {year}")
st.header("Orders of the year")
st.dataframe(orders)
st.metric("Average amount", orders["AMOUNT"].mean())
