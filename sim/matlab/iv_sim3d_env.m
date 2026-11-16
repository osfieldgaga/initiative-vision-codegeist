function iv_sim3d_env()
%IV_SIM3D_ENV Let MATLAB start the Unreal 3D engine on Linux distributions newer than MATLAB's.
%   The sim3d launcher preloads every /usr/lib/x86_64-linux-gnu/libvulkan* before starting the engine. On
%   Debian 13 that includes Mesa's Vulkan drivers, which need a newer libstdc++ than the one MATLAB ships in
%   matlabroot/sys/os/glnxa64 and puts first on LD_LIBRARY_PATH, so the shell that starts the engine dies
%   ("3D simulation engine executable failed to start"). Child processes started after this call use the
%   library path without that folder. MATLAB itself is unaffected; nothing in the installation changes.
if ~isunix || ismac
    return
end
p = strsplit(getenv('LD_LIBRARY_PATH'), ':');
p = p(~contains(p, fullfile(matlabroot, 'sys', 'os')));
setenv('LD_LIBRARY_PATH', strjoin(p, ':'));
end
