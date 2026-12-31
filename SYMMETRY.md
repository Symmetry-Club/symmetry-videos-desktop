# Symmetry Videos (desktop)

Symmetry's internal edition of the Cap desktop app (`apps/desktop-gpui`), modified by SymmetryClub LLC on 2026-12-18 and
based on [CapSoftware/Cap](https://github.com/CapSoftware/Cap) tag `cap-v0.7.1` (7bbbf3f7c59dddf1423900a3efbc75fd7a2f8f4a).
Licensed under AGPL-3.0 (see `LICENSE`); Cap's commercial licence does not apply to these builds.

Changes from upstream:

- default server `https://videos.symmetry.club` (`apps/desktop-gpui/src/store.rs`);
- name «Symmetry Videos», Symmetry icon, identifier `club.symmetry.videos` instead of `so.cap.desktop`, so it never
  replaces or shares data with an official Cap install;
- automatic updates from Cap's CrabNebula feed turned off (`apps/desktop-gpui/src/updates.rs`, `tauri.conf.json`);
- sign-in probes the default server for `state` support like any other server, since ours does not return it
  (`apps/desktop-gpui/src/sign_in.rs`);
- on Hyprland and wlroots the recording controls stay on screen, and take their own size back when the desktop gives them
  another (`apps/desktop-gpui/src/app_windows.rs`, `controls_window.rs`);
- one build workflow, `.github/workflows/symmetry-videos.yml` (upstream workflows removed).

Downloads and install steps: https://videos.symmetry.club/app
