#pragma once

// PhoneSetup's helpers without sockets or timers, for its tests.

#include <QByteArray>
#include <QHostAddress>
#include <QList>
#include <QString>

namespace phonesetup {
// Private, link-local and loopback addresses (IPv4, mapped IPv4 and IPv6).
bool isLanAddress(QHostAddress address);
// The first LAN address, else the first address, else "127.0.0.1".
QString pickLanAddress(const QList<QHostAddress> &ipv4Candidates);
// One PTR question for _home-assistant._tcp.local.
QByteArray mdnsQuery();
// Home Assistant's address from an mDNS answer: its A record, else the sender; empty when the
// packet is not an answer about Home Assistant or cannot be read.
QString parseMdnsAnswer(const QByteArray &packet, const QHostAddress &sender);
}
