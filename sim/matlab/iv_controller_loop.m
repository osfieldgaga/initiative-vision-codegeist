function tr = iv_controller_loop(scn, ctl, dt)
%IV_CONTROLLER_LOOP Closed-loop run of the stop-line controller on a longitudinal vehicle model.
%   tr = iv_controller_loop(scenario, controller, dt) with the structs from the JSON files in sim/scenarios
%   and sim/controllers. Returns a struct of column vectors sampled every dt seconds:
%     t, x, y, yaw (rad), v (m/s), a (m/s^2, actual), a_cmd, brake (0/1), brake_pct, accel_pct,
%     detected (0/1), standstill (0/1)
%   plus the metrics the requirement REQ-STOP-01 is checked with:
%     tr.metrics.min_speed_mph    lowest speed within 10 m before or after the stop line
%     tr.metrics.stop_gap_m       stop line minus front bumper when the car first stops (negative = past it)
%     tr.metrics.peak_decel_mps2  largest deceleration
%
%   The controller sees the stop line only within detect_range_m (ground truth from the scenario, limited
%   by range: this models the controller's own perception, not the camera pipeline). reaction_s after it
%   first sees the line, it brakes with the deceleration that stops stop_margin_m before the line, once that
%   reaches brake_start_mps2, capped at decel_max_mps2. The brakes follow the command with a first-order
%   lag (actuator_tau_s). The car holds hold_s after stopping, then the run ends.
if nargin < 3, dt = 0.05; end
p = ctl.params;
HALF_LENGTH = 2.4;                 % m, vehicle origin (centre) to front bumper (Sedan mesh, top view)
v0 = scn.approach_mph * 0.44704;
line = scn.stop_line_x_m;

n = ceil(scn.max_s / dt) + 1;
t = (0:n-1)' * dt;
[x, v, a, acmd, det, brk] = deal(zeros(n, 1));
x(1) = scn.start.x_m; v(1) = v0;
seenAt = inf; braking = false; stoppedAt = inf; last = n;
for k = 1:n-1
    d = line - (x(k) + HALF_LENGTH);                 % bumper to stop line
    if isinf(seenAt) && d <= p.detect_range_m
        seenAt = t(k);
    end
    det(k) = ~isinf(seenAt);
    cmd = 0;
    if t(k) >= seenAt + p.reaction_s && isinf(stoppedAt)
        need = v(k)^2 / (2 * max(d - p.stop_margin_m, 0.1));
        if d - p.stop_margin_m <= 0, need = p.decel_max_mps2; end
        if braking || need >= p.brake_start_mps2
            braking = true;
            cmd = -min(need, p.decel_max_mps2);
        end
    end
    if ~isinf(stoppedAt), cmd = -p.decel_max_mps2; end   % hold the brake while stopped
    acmd(k) = cmd;
    a(k+1) = a(k) + (cmd - a(k)) * dt / p.actuator_tau_s;
    v(k+1) = max(v(k) + a(k+1) * dt, 0);
    if v(k+1) == 0, a(k+1) = 0; end                  % a stopped car isn't decelerating
    x(k+1) = x(k) + (v(k) + v(k+1)) / 2 * dt;
    brk(k+1) = braking || ~isinf(stoppedAt);
    if isinf(stoppedAt) && braking && v(k+1) < 0.01
        stoppedAt = t(k+1);
    end
    if t(k+1) >= stoppedAt + scn.hold_s
        last = k + 1;
        break
    end
end
det(last) = det(max(last-1, 1)); acmd(last) = acmd(max(last-1, 1));
keep = 1:last;
tr.t = t(keep); tr.x = x(keep); tr.v = v(keep); tr.a = a(keep); tr.a_cmd = acmd(keep);
tr.y = repmat(scn.start.y_m, numel(keep), 1);
tr.yaw = repmat(deg2rad(scn.start.yaw_deg), numel(keep), 1);
tr.detected = det(keep);
tr.brake = brk(keep);
tr.brake_pct = round(100 * min(max(-tr.a, 0) / 8, 1) .* tr.brake);
tr.accel_pct = round(15 * (~tr.brake & tr.v > 0));
tr.standstill = double(tr.v < 0.01);

bumper = tr.x + HALF_LENGTH;
near = abs(bumper - line) <= 10;
if ~any(near), near = true(size(bumper)); end
tr.metrics.min_speed_mph = min(tr.v(near)) / 0.44704;
iStop = find(tr.standstill, 1);
if isempty(iStop)
    tr.metrics.stop_gap_m = line - bumper(end);
else
    tr.metrics.stop_gap_m = line - bumper(iStop);
end
tr.metrics.peak_decel_mps2 = max(-tr.a);
tr.metrics.detected_at_s = seenAt;
tr.metrics.stopped_at_s = stoppedAt;
end
