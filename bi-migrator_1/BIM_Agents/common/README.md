# common/

Gate scripts shared by the Node-based writers (Power BI, Tableau, QuickSight, Streamlit, Omni).
They check a build folder: `doctor.*` (runtime present), `assert-doctor-ran.*`,
`assert-outputs.*` (expected files exist), `assert-gaps-reviewed.*` (every gap acknowledged),
`assert-parity.*` (parity report passes). Python and Ruby versions are equivalent. Use either.
Library: `scripts/lib/node_gates.{py,rb}`. Optional. The write agent may use them as a
pre-publish checklist.
