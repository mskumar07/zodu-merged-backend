-- tbl_attendance: where the phone was at each check-in / check-out.
--
--   check_in_latitude,  check_in_longitude    the device's position at check-in
--   check_out_latitude, check_out_longitude   the device's position at check-out
--
-- Sent by the mobile app when the branch has Geofencing switched on (Attendance Settings > General), for button,
-- face and kiosk punches alike. The geofence check (rules/punch-rules.js) already uses them; storing them lets a
-- manager see later where a punch was made. NULL: no position was sent (web, a device, geofencing off, or rows
-- from before this column), never "0, 0".
--
-- NUMERIC(9,6): six decimals is about 0.1 m, more than any phone's GPS. Adding nullable columns without a default
-- does not rewrite the table. Idempotent: safe to re-run.

ALTER TABLE tbl_attendance
    ADD COLUMN IF NOT EXISTS check_in_latitude   NUMERIC(9, 6),
    ADD COLUMN IF NOT EXISTS check_in_longitude  NUMERIC(9, 6),
    ADD COLUMN IF NOT EXISTS check_out_latitude  NUMERIC(9, 6),
    ADD COLUMN IF NOT EXISTS check_out_longitude NUMERIC(9, 6);
