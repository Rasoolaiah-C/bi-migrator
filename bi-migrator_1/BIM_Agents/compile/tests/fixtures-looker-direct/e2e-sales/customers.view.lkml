view: customers {
  sql_table_name: CUSTOMERS ;;

  dimension: id {
    primary_key: yes
    hidden: yes
    type: number
    sql: ${TABLE}.ID ;;
  }
  dimension: name {
    type: string
    sql: ${TABLE}.NAME ;;
  }
  dimension: region {
    type: string
    sql: ${TABLE}.REGION ;;
  }
  dimension: segment {
    type: string
    sql: COALESCE(${TABLE}.SEGMENT, 'Unknown') ;;
  }
  measure: customer_count {
    type: count
  }
}
