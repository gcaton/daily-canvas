uuid := "bing-wallpaper@gcaton.local"

# Reinstall the extension and toggle it so the shell picks up changes (Wayland-friendly).
update:
    gnome-extensions disable {{uuid}} || true
    make uninstall
    make install
    glib-compile-schemas ~/.local/share/gnome-shell/extensions/{{uuid}}/schemas/
    gnome-extensions enable {{uuid}}
    gnome-extensions info {{uuid}} | grep -E "(Enabled|State)"
