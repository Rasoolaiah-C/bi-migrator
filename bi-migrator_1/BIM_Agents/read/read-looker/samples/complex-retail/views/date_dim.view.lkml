view: date_dim {
  sql_table_name: DEMO_DB.DEMO.DATE_DIM ;;

  dimension: date_key {
    primary_key: yes
    hidden: yes
    type: number
    sql: ${TABLE}.DATE_KEY ;;
  }

  dimension_group: calendar {
    type: time
    timeframes: [date, week, month, quarter, year]
    datatype: date
    sql: ${TABLE}.CALENDAR_DATE ;;
  }

  dimension: year         { type: number  sql: ${TABLE}.YEAR ;; }
  dimension: fiscal_quarter { type: string  sql: 'FY' || ${TABLE}.FISCAL_YEAR || '-Q' || ${TABLE}.FISCAL_QUARTER ;; }
  dimension: is_holiday   { type: yesno   sql: ${TABLE}.IS_HOLIDAY = 1 ;; }
}
