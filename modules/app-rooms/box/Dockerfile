# The App rooms box image: a virtual screen (Xvfb), a bare window manager (openbox) and the room tools (roomd, roomctl).
# The build context is the REPO ROOT:
#   docker build -t mm-room-box:<hash> -f modules/app-rooms/box/Dockerfile .
# It holds no secrets and no host folder. The container is run as a plain uid:gid (--user), read-only, no capabilities,
# so nothing here may need root at run time (the session bus needs a machine id and a name for the uid: a fixed id here, nss_wrapper in roomd). HOME is /home/room (a mount), /tmp and /run are tmpfs.
# roomd is PID 1 (under --init); the app itself is started later by `roomctl app-start`.
FROM debian:bookworm-slim@sha256:8fc23199a66929a35c183c2592c022cd5a99f07fd512fc0e1b9cee4b7329fe2c
LABEL mm.room.box="1"
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
    xvfb x11-utils xdotool openbox imagemagick \
    python3 python3-tk dbus-x11 at-spi2-core python3-pyatspi python3-gi gir1.2-gtk-3.0 gir1.2-atspi-2.0 libnss-wrapper \
    fonts-dejavu-core libgl1 libegl1 libxkbcommon-x11-0 libxcb-cursor0 libxcb-icccm4 libxcb-image0 \
    libxcb-keysyms1 libxcb-randr0 libxcb-render-util0 libxcb-shape0 libxcb-xinerama0 libxcb-xkb1 \
    libfontconfig1 libglib2.0-0 libgtk-3-0 libnss3 libasound2 \
    nodejs dpkg ca-certificates x11vnc websockify python3-websockify \
 && rm -rf /var/lib/apt/lists/* /var/cache/apt/* \
 && mkdir -p /home/room /opt/room /var/lib/dbus /tmp/.X11-unix \
 && chmod 1777 /tmp /tmp/.X11-unix && chmod 0777 /home/room \
 && echo 5d0c1f3a7b6e4c2f9a8d7e6b5c4a3f21 > /etc/machine-id && echo 5d0c1f3a7b6e4c2f9a8d7e6b5c4a3f21 > /var/lib/dbus/machine-id \
 && chmod 0644 /etc/machine-id /var/lib/dbus/machine-id
COPY lib/browser-box/egress-proxy.js /opt/room/egress-proxy.js
COPY modules/app-rooms/box/roomd modules/app-rooms/box/roomctl /usr/local/bin/
RUN chmod 0644 /opt/room/egress-proxy.js && chmod 0755 /usr/local/bin/roomd /usr/local/bin/roomctl
ENV DISPLAY=:1 \
    HOME=/home/room \
    XDG_RUNTIME_DIR=/tmp/runtime \
    LIBGL_ALWAYS_SOFTWARE=1
WORKDIR /home/room
ENTRYPOINT ["/usr/local/bin/roomd"]
