function sessionDir = run_scenario(scenarioFile, controllerFile, outRoot, opts)
%RUN_SCENARIO Run one scenario with one controller version and write it as a drive session.
%   sessionDir = run_scenario('sim/scenarios/S01-stop-25mph.json', 'sim/controllers/stopline-1.1.0.json', 'sim/out/sessions')
%
%   1. Closed loop: iv_controller_loop runs the controller on a longitudinal vehicle model (dt = 0.05 s).
%   2. Render: the trajectory drives a car in the Unreal scene (Simulink 3D blocks of the Automated Driving
%      Toolbox), with a camera that is a digital twin of the recording car's camera (IMX219 intrinsics and
%      radial distortion from lld.py, mounted 90 degrees rotated), so the unchanged perception code reads
%      simulated frames the way it reads real ones.
%   3. Write the session in the recorder's format: frames/ (raw orientation, 1080x1080), frames.csv,
%      decoded.csv (the CAN columns the pipeline reads), plus session.json (kind "simulated", scenario,
%      controller, ground truth, metrics) and PRIVACY.md (synthetic: no people, plates, GPS or VIN).
%
%   opts.camHz (default 10), opts.render (default true; false writes the session without frames, for tests)
if nargin < 4, opts = struct(); end
if ~isfield(opts, 'camHz'), opts.camHz = 10; end
if ~isfield(opts, 'render'), opts.render = true; end
DT = 0.05;
SIZE = 1080;                         % px; the camera block's maximum (the recorder's full res is 1280, the privacy copy 640).
                                     % At 640 a stop sign 10 m off the lane never reaches the sign reader's minimum area.

scn = jsondecode(fileread(scenarioFile));
ctl = jsondecode(fileread(controllerFile));
tr = iv_controller_loop(scn, ctl, DT);

startUtc = datetime('now', 'TimeZone', 'UTC');
vtag = strrep(ctl.version, '.', '');
session = sprintf('%sZ-sim%sv%s', char(startUtc, 'yyyyMMdd''T''HHmmss'), scn.id, vtag);
sessionDir = fullfile(outRoot, session);
mkdir(fullfile(sessionDir, 'frames'));
T0_NS = int64(1e12);                 % monotonic clock origin, as on the recorder (arbitrary)

% ---- frames ---------------------------------------------------------------------------------------------
tCam = (0:1/opts.camHz:tr.t(end))';
if opts.render
    img = render(scn, tr, tCam, SIZE);
else
    img = zeros(SIZE, SIZE, 3, numel(tCam), 'uint8');
end
fid = fopen(fullfile(sessionDir, 'frames.csv'), 'w');
fprintf(fid, 'seq,filename,timestamp_ns\n');
for k = 1:numel(tCam)
    ts = T0_NS + int64(round(tCam(k) * 1e9));
    name = sprintf('%08d_%d.jpg', k - 1, ts);
    % the recorder's camera is mounted rotated: lld.undistort_frame turns raw frames clockwise to upright,
    % so the raw frame is the upright render turned counter-clockwise
    imwrite(rot90(img(:, :, :, k), 1), fullfile(sessionDir, 'frames', name), 'Quality', 92);
    fprintf(fid, '%d,frames/%s,%d\n', k - 1, name, ts);
end
fclose(fid);

% ---- CAN (decoded.csv: full snapshots, one row per 0.05 s) ----------------------------------------------
fid = fopen(fullfile(sessionDir, 'decoded.csv'), 'w');
fprintf(fid, ['timestamp_ns,seq,message,EBCMWheelSpdFront.vehicle_speed_mps,VehicleSpeed,SteeringWheelAngle,' ...
    'YawRate,LateralAcceleration,AcceleratorPedal2,EBCMBrakePedalPosition.BrakePressed,UserBrakePressure,' ...
    'TurnSignals,Standstill,PRNDL2\n']);
for k = 1:numel(tr.t)
    ts = T0_NS + int64(round(tr.t(k) * 1e9));
    fprintf(fid, '%d,%d,SimState,%.3f,%.2f,0.0,0.0,0.0,%d,%d,%d,0,%d,D\n', ts, k - 1, tr.v(k), ...
        tr.v(k) / 0.44704, round(tr.accel_pct(k) * 254 / 100), tr.brake(k), tr.brake_pct(k), tr.standstill(k));
end
fclose(fid);

% ---- truth, metrics, provenance -------------------------------------------------------------------------
meta.kind = 'simulated';
meta.session = session;
meta.created_utc = char(startUtc, 'yyyy-MM-dd''T''HH:mm:ss''Z''');
meta.scenario = scn;
meta.controller = ctl;
meta.toolchain = struct('matlab', version('-release'), 'scene', scn.scene, ...
    'model', 'longitudinal point mass, first-order brake lag; Unreal render via Simulation 3D blocks');
meta.camera = camera_twin(SIZE);
meta.camera.hz = opts.camHz;
meta.camera.rendered = opts.render;
meta.metrics = tr.metrics;
iStop = find(tr.standstill, 1);
if isempty(iStop), detail = 'no_stop'; else, detail = 'full_stop'; end
if isempty(iStop) && tr.metrics.min_speed_mph < 5, detail = 'rolling_stop'; end
% the ground-truth event: the stop sign interaction, from 8 s before the bumper is within 3 m of the sign
% (or before the car stopped, if it stopped earlier) to the end of the run
iSign = find(tr.x + 2.4 >= scn.sign.x_m - 3, 1);
if isempty(iSign), iSign = numel(tr.t); end
if ~isempty(iStop), iSign = min(iSign, iStop); end
tSign = tr.t(iSign);
meta.truth.events = struct('type', 'stop_sign', 'side', '', 'detail', detail, ...
    't_start', round(max(tSign - 8, 0), 2), 't_end', round(tr.t(end), 2), ...
    'sign', scn.sign, 'stop_line_x_m', scn.stop_line_x_m);
fid = fopen(fullfile(sessionDir, 'session.json'), 'w');
fprintf(fid, '%s', jsonencode(meta, 'PrettyPrint', true));
fclose(fid);
fid = fopen(fullfile(sessionDir, 'PRIVACY.md'), 'w');
fprintf(fid, ['# Synthetic drive\n\nRendered in MATLAB %s (Unreal scene "%s") by sim/matlab/run_scenario.m. ' ...
    'No real people, number plates, places, GPS or VIN: nothing to blur or remove.\n'], version('-release'), scn.scene);
fclose(fid);
fprintf('%s: %d frames, %.1f s, min %.2f mph, gap %.2f m, peak %.2f m/s^2\n', session, numel(tCam), ...
    tr.t(end), tr.metrics.min_speed_mph, tr.metrics.stop_gap_m, tr.metrics.peak_decel_mps2);
end

function cam = camera_twin(SIZE)
% The recording car's IMX219 intrinsics (lld.py, calibrated at 1280x1280 in the raw, rotated orientation),
% scaled to SIZE and expressed for the upright image the engine renders (raw = upright turned CCW):
% fx_up = fy_raw, fy_up = fx_raw, cx_up = W - cy_raw, cy_up = cx_raw. Radial distortion is rotation-invariant.
s = SIZE / 1280;
fxr = 908.3685 * s; fyr = 912.6167 * s; cxr = 647.8779 * s; cyr = 576.7830 * s;
cam.size = [SIZE SIZE];
cam.focal_px = [fyr fxr];
cam.center_px = [SIZE - cyr, cxr];
cam.radial = [-0.3404 0.1337];
% Mount: chosen so the unchanged lane code measures a simulated lane the way it measures real ones. lld.py's
% bird's-eye warp was calibrated with cones in the real car (its "metres" are uncalibrated units: the
% 2026-10-22 drive reads a median lane width of 5.11). A sweep of height and pitch on a straight 3.9 m sim
% lane (2026-11-15) gave 5.07 at 1.4 m height, tilted 20 degrees up, with both lines found and the lane
% valid; level mounts put the lines outside the warp window. Positive pitch looks down.
cam.mount = 'Origin';
cam.mount_xyz_m = [1.9 0 1.4];
cam.mount_rpy_deg = [0 -20 0];
end

function img = render(scn, tr, tCam, SIZE)
iv_sim3d_env();
cam = camera_twin(SIZE);
m = 'iv_scenario';
if bdIsLoaded(m), close_system(m, 0); end
new_system(m);
load_system('drivingsim3d');
add_block('drivingsim3d/Simulation 3D Scene Configuration', [m '/Scene']);
set_param([m '/Scene'], 'SceneDesc', scn.scene, 'EnableWindow', 'off', 'Ts', '0.05');
add_block('drivingsim3d/Simulation 3D Vehicle with Ground Following', [m '/Car']);
set_param([m '/Car'], 'ActorName', 'Ego', 'PassVehMesh', 'Sedan', 'VehColor', 'White');
names = {'X', 'Y', 'Yaw'};
data = {tr.x, tr.y, tr.yaw};
for i = 1:3
    var = ['iv_traj_' names{i}];
    assignin('base', var, [tr.t, data{i}]);
    add_block('simulink/Sources/From Workspace', [m '/' names{i}], 'VariableName', var, 'Interpolate', 'on', ...
        'OutputAfterFinalValue', 'Holding final value');
    add_line(m, [names{i} '/1'], ['Car/' num2str(i)]);
end
add_block('drivingsim3d/Simulation 3D Camera', [m '/Cam']);
set_param([m '/Cam'], 'vehTag', 'Ego', 'mountLoc', cam.mount, 'offsetFlag', 'on', ...
    'tmountOffset', mat2str(cam.mount_xyz_m), 'rmountOffset', mat2str(cam.mount_rpy_deg), ...
    'ImageSize', mat2str([SIZE SIZE]), 'FocalLength', mat2str(cam.focal_px, 7), ...
    'OpticalCenter', mat2str(cam.center_px, 7), 'RadialDistortion', mat2str(cam.radial), ...
    'SampleTime', num2str(tCam(2) - tCam(1)));
add_block('simulink/Sinks/To Workspace', [m '/Img'], 'VariableName', 'img', 'SaveFormat', 'Array', ...
    'SampleTime', num2str(tCam(2) - tCam(1)));
add_line(m, 'Cam/1', 'Img/1');
set_param(m, 'StopTime', num2str(tCam(end)), 'SolverType', 'Fixed-step', 'FixedStep', '0.05');
out = sim(m);
img = out.img;
close_system(m, 0);
n = min(size(img, 4), numel(tCam));
img = img(:, :, :, 1:n);
if n < numel(tCam)   % the engine can drop the last sample; repeat the final frame
    img(:, :, :, end+1:numel(tCam)) = repmat(img(:, :, :, end), 1, 1, 1, numel(tCam) - n);
end
end
