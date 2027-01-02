// PlayerOverlays and what it stands on, the link with files and the sealed pictures, against the
// player of fakedisplay.h, which looks at every file it is handed as the real one does.
#include "dvplayerlink.h"
#include "fakedisplay.h"
#include "playeroverlays.h"
#include "sealedimage.h"
#include "support.h"
#include <QPainter>
#include <QSignalSpy>
#include <QTest>
#include <sys/resource.h>

using Layer = PlayerOverlays::Layer;

namespace {
Layer at(QRect rect, double opacity = 1, int fade = 0, int z = -1) {
    Layer layer;
    layer.at = rect;
    layer.opacity = opacity;
    layer.fadeMs = fade;
    layer.z = z;
    return layer;
}

Layer colour(QRect rect, const QColor &solid, double opacity, int fade = 0) {
    Layer layer = at(rect, opacity, fade, -500);
    layer.solid = solid;
    return layer;
}

QImage plain(QSize size, const QColor &colour) {
    QImage image(size, QImage::Format_RGBA8888_Premultiplied);
    image.fill(colour);
    return image;
}

// No file can be opened any more.
struct NoFiles {
    rlimit before{};
    NoFiles() {
        getrlimit(RLIMIT_NOFILE, &before);
        rlimit none{0, before.rlim_max};
        setrlimit(RLIMIT_NOFILE, &none);
    }
    ~NoFiles() { setrlimit(RLIMIT_NOFILE, &before); }
};

struct Rig {
    FakeDvPlayer player;
    DvPlayerLink link;
    PlayerOverlays overlays{&link};
    QSignalSpy taken{&overlays, &PlayerOverlays::taken};

    Rig() {
        player.listen();
        QSignalSpy ready(&link, &DvPlayerLink::ready);
        link.open(FakeDvPlayer::path());
        support::waitFor([&] { return ready.count() == 1; });
        player.held = true;
        player.state = QStringLiteral("playing");
        overlays.setSending(true);
    }
    void fill(const QString &name, const QImage &image, QPoint to = {}) {
        overlays.setPixels(name, QRect(to, image.size()), image.constBits(), image.bytesPerLine());
    }
    // Everything said has reached the player.
    bool settled(int batches) {
        return support::waitFor([&] { return player.batches.size() >= batches && taken.count() >= batches; })
            && (QTest::qWait(30), player.batches.size() == batches);
    }
    QJsonArray ops(int batch) const { return player.batches.at(batch).value("ops").toArray(); }
    QColor shown(int x, int y) const { return player.picture().pixelColor(x, y); }
};
}

class TestPlayerOverlays : public QObject {
    Q_OBJECT
private slots:
    void initTestCase() {
        QVERIFY(dir_.isValid());
        qputenv("XDG_RUNTIME_DIR", dir_.path().toUtf8());
    }

    // ---- files ----

    void aHandle() {
        int files[2];
        QCOMPARE(::pipe(files), 0);
        {
            FileHandle first(files[0]), second;
            QVERIFY(!second.isValid());
            second = std::move(first);
            QCOMPARE(second.get(), files[0]);
            QVERIFY(!first.isValid());
            const FileHandle third(std::move(second));
            QVERIFY(third.isValid());
        }
        QCOMPARE(::fcntl(files[0], F_GETFD), -1);
        ::close(files[1]);
    }

    void aSealedImage() {
        QImage image = plain({4, 3}, Qt::red);
        image.setPixelColor(2, 1, Qt::blue);
        // A part of it, without the rest of its rows.
        const FileHandle file = sealedImage(image.constScanLine(1) + 4, image.bytesPerLine(), {2, 2});
        QVERIFY(file.isValid());
        quint32 pixels[5] = {};
        QCOMPARE(::pread(file.get(), pixels, sizeof pixels, 0), 16);
        QCOMPARE(pixels[0], 0xff0000ffu);
        QCOMPARE(pixels[1], 0xffff0000u);
        QCOMPARE(pixels[3], 0xff0000ffu);
        QVERIFY(::pwrite(file.get(), pixels, 4, 0) < 0);
        QVERIFY(::ftruncate(file.get(), 4) < 0);
        NoFiles none;
        QVERIFY(!sealedImage(image.constBits(), image.bytesPerLine(), image.size()).isValid());
    }

    // ---- the link ----

    // More than the socket takes while the player is busy. Nothing is lost or mixed up.
    void aPlayerThatDoesNotRead() {
        Rig rig;
        rig.player.stopReading(true);
        const QString title(1000, u'x');
        QSignalSpy refused(&rig.link, &DvPlayerLink::refused);
        QStringList errors;
        connect(&rig.link, &DvPlayerLink::refused, this, [&](const QString &, const QString &error) { errors << error; });
        for (int i = 0; i < 1000; ++i) QVERIFY(rig.link.send(QStringLiteral("seek"), {{"by", 1}, {"title", title}}) > 0);
        rig.overlays.setLayers({{"bar", at({0, 0, 8, 8})}});
        rig.fill("bar", plain({8, 8}, Qt::green));
        rig.overlays.commit();
        QTest::qWait(50);
        QCOMPARE(rig.player.requests.size(), 0);
        rig.player.stopReading(false);
        QTRY_COMPARE_WITH_TIMEOUT(errors.size(), 1000, 20000);
        QCOMPARE(QSet<QString>(errors.cbegin(), errors.cend()), QSet<QString>{"bad-value"});
        QTRY_COMPARE(rig.player.batches.size(), 1);
        QCOMPARE(rig.shown(4, 4), QColor(Qt::green));
    }

    void aPlayerThatIsGone() {
        Rig rig;
        QSignalSpy lost(&rig.link, &DvPlayerLink::lost);
        rig.player.hangUp();
        // Before the application has heard of it.
        QVERIFY(rig.link.send(QStringLiteral("play")) > 0);
        QTRY_COMPARE(lost.count(), 1);
        QCOMPARE(rig.link.send(QStringLiteral("play")), 0);
        rig.overlays.setLayers({{"scrim", colour({0, 0, 8, 8}, Qt::black, 1)}});
        rig.overlays.commit();
        QCOMPARE(rig.taken.count(), 0);
    }

    // ---- what is sent ----

    void aLayerComesMovesAndGoes() {
        Rig rig;
        rig.overlays.setLayers({{"bar", at({10, 20, 40, 30}, 1, 200, -890)}});
        QVERIFY(rig.overlays.has("bar"));
        rig.fill("bar", plain({40, 30}, Qt::red));
        rig.overlays.commit();
        QVERIFY(rig.settled(1));
        QJsonObject op = rig.ops(0).first().toObject();
        QCOMPARE(op.value("cmd").toString(), QStringLiteral("overlay-set"));
        QCOMPARE(op.value("nits").toInt(), 440);
        QCOMPARE(op.value("z").toInt(), -890);
        QCOMPARE(op.value("fade_ms").toInt(), 200);
        QCOMPARE(rig.shown(10, 20), QColor(Qt::red));
        QCOMPARE(rig.shown(9, 20), QColor(Qt::black));
        QVERIFY(rig.overlays.isSeen());

        // The same again is nothing.
        rig.fill("bar", plain({40, 30}, Qt::red));
        rig.overlays.setLayers({{"bar", at({10, 20, 40, 30}, 1, 200, -890)}});
        rig.overlays.commit();
        QVERIFY(rig.settled(1));

        // Only what differs is sent, as a part.
        const qint64 before = rig.player.bytesSent;
        QImage some = plain({10, 10}, Qt::red);
        some.setPixelColor(3, 4, Qt::blue);
        some.setPixelColor(5, 6, Qt::blue);
        rig.fill("bar", some, {20, 10});
        rig.overlays.commit();
        QVERIFY(rig.settled(2));
        QCOMPARE(rig.player.bytesSent - before, 3 * 3 * 4);
        op = rig.ops(1).first().toObject();
        QCOMPARE(op.value("cmd").toString(), QStringLiteral("overlay-update"));
        QCOMPARE(op.value("rect").toArray(), (QJsonArray{23, 14, 3, 3}));
        QVERIFY(!op.contains("opacity") && !op.contains("x"));
        QCOMPARE(rig.shown(10 + 23, 20 + 14), QColor(Qt::blue));

        rig.overlays.setLayers({{"bar", at({100, 20, 40, 30}, 0, 300, -890)}});
        rig.overlays.commit();
        QVERIFY(rig.settled(3));
        op = rig.ops(2).first().toObject();
        QCOMPARE(op.value("x").toInt(), 100);
        QCOMPARE(op.value("opacity").toDouble(), 0.0);
        QCOMPARE(op.value("fade_ms").toInt(), 300);
        QVERIFY(!op.contains("fd"));
        QVERIFY(!rig.overlays.isSeen());

        // Shown again: no pixels.
        rig.overlays.setLayers({{"bar", at({100, 20, 40, 30}, 1, 0, -890)}});
        rig.overlays.commit();
        QVERIFY(rig.settled(4));
        QCOMPARE(rig.ops(3).first().toObject().keys(), (QStringList{"cmd", "opacity", "overlay"}));
        QCOMPARE(rig.overlays.takeSent().value("bar"), 40 * 30 * 4 + 36);
        QVERIFY(rig.overlays.takeSent().isEmpty());

        rig.overlays.setLayers({});
        rig.overlays.commit();
        QVERIFY(rig.settled(5));
        QVERIFY(rig.player.overlays.isEmpty());
        QVERIFY(!rig.overlays.has("bar"));
    }

    void everythingInOneBatch() {
        Rig rig;
        rig.overlays.setLayers({{"bar", at({0, 0, 20, 20}, 1, 0, -890)}, {"menu", at({5, 5, 10, 10}, 1, 180, -490)},
                                {"scrim", colour({0, 0, 200, 100}, QColor("#030408"), 0.78, 150)}});
        rig.fill("bar", plain({20, 20}, Qt::white));
        rig.fill("menu", plain({10, 10}, Qt::green));
        rig.overlays.commit();
        QVERIFY(rig.settled(1));
        QCOMPARE(rig.ops(0).size(), 3);
        QCOMPARE(rig.player.overlays.value("scrim").solid, QColor("#030408"));
        QCOMPARE(rig.shown(7, 7), QColor(Qt::green));
        QVERIFY(rig.shown(1, 1).red() < 70);
    }

    // A box of another size takes the old one's place, without a fade.
    void anotherSize() {
        Rig rig;
        rig.overlays.setLayers({{"toast", at({0, 0, 10, 10}, 1, 200)}});
        rig.fill("toast", plain({10, 10}, Qt::red));
        rig.overlays.commit();
        QVERIFY(rig.settled(1));
        rig.overlays.setLayers({{"toast", at({0, 0, 20, 10}, 1, 200)}});
        // Read before it changed, and for one that is not there.
        rig.fill("toast", plain({30, 30}, Qt::blue));
        rig.fill("nobody", plain({2, 2}, Qt::blue));
        rig.fill("toast", plain({20, 10}, Qt::green));
        rig.overlays.commit();
        QVERIFY(rig.settled(2));
        const QJsonObject op = rig.ops(1).first().toObject();
        QCOMPARE(op.value("cmd").toString(), QStringLiteral("overlay-set"));
        QVERIFY(!op.contains("fade_ms"));
        QCOMPARE(rig.shown(19, 9), QColor(Qt::green));
    }

    // What a second look finds: rounding is no change, and what is one comes without it.
    void rounding() {
        Rig rig;
        rig.overlays.setLayers({{"bar", at({0, 0, 20, 10})}});
        rig.fill("bar", plain({20, 10}, QColor(100, 100, 100)));
        rig.overlays.commit();
        QVERIFY(rig.settled(1));
        QImage seen = plain({20, 10}, QColor(102, 98, 100));
        const auto look = [&] {
            rig.overlays.setPixels("bar", seen.rect(), seen.constBits(), seen.bytesPerLine(), true);
            rig.overlays.commit();
        };
        look();
        QVERIFY(rig.settled(1));
        seen.setPixelColor(7, 3, QColor(103, 100, 100));
        seen.setPixelColor(9, 5, Qt::red);
        look();
        QVERIFY(rig.settled(2));
        QCOMPARE(rig.ops(1).first().toObject().value("rect").toArray(), (QJsonArray{7, 3, 3, 3}));
        QCOMPARE(rig.shown(9, 5), QColor(Qt::red));
        QCOMPARE(rig.shown(0, 0), QColor(100, 100, 100));
    }

    // Small changes far from each other: the large box around them is not sent.
    void scatteredChanges() {
        Rig rig;
        rig.overlays.setLayers({{"bar", at({0, 0, 400, 400})}});
        rig.fill("bar", plain({400, 400}, Qt::red));
        rig.overlays.commit();
        QVERIFY(rig.settled(1));
        qint64 before = rig.player.bytesSent;
        for (const QPoint to : {QPoint(0, 0), QPoint(390, 200), QPoint(10, 390), QPoint(0, 12)}) rig.fill("bar", plain({8, 8}, Qt::blue), to);
        rig.overlays.commit();
        QVERIFY(rig.settled(2));
        QCOMPARE(rig.ops(1).size(), 3);
        QVERIFY(rig.player.bytesSent - before < 2000);
        for (const QPoint at : {QPoint(0, 0), QPoint(390, 200), QPoint(10, 390), QPoint(0, 12)}) QCOMPARE(rig.shown(at.x(), at.y()), QColor(Qt::blue));
        QCOMPARE(rig.shown(100, 100), QColor(Qt::red));
        // Too many to tell apart.
        before = rig.player.bytesSent;
        for (int i = 0; i < 20; ++i) rig.fill("bar", plain({1, 1}, Qt::green), {i * 10 + 100, i * 10 + 100});
        rig.overlays.commit();
        QVERIFY(rig.settled(3));
        QCOMPARE(rig.ops(2).size(), 1);
        QCOMPARE(rig.player.bytesSent - before, 191 * 191 * 4);
    }

    // While one batch is under way the next changes replace each other.
    void oneBatchAtATime() {
        Rig rig;
        rig.player.takenSaid = false;
        rig.overlays.setLayers({{"bar", at({0, 0, 10, 10})}});
        rig.fill("bar", plain({10, 10}, Qt::red));
        rig.overlays.commit();
        QTRY_COMPARE(rig.player.batches.size(), 1);
        for (const auto next : {Qt::blue, Qt::yellow, Qt::green}) {
            rig.fill("bar", plain({10, 10}, next));
            rig.overlays.commit();
        }
        QTest::qWait(50);
        QCOMPARE(rig.player.batches.size(), 1);
        // Another program's, or an old one.
        rig.player.tell({{"event", "overlay-taken"}, {"id", 9999}});
        QTest::qWait(50);
        QCOMPARE(rig.player.batches.size(), 1);
        rig.player.tell({{"event", "overlay-taken"}, {"id", rig.player.batches.first().value("id")}});
        QTRY_COMPARE(rig.player.batches.size(), 2);
        QCOMPARE(rig.shown(1, 1), QColor(Qt::green));
        // A film that stands still because it buffers draws nothing and says nothing.
        rig.fill("bar", plain({10, 10}, Qt::white));
        rig.overlays.commit();
        QTRY_COMPARE_WITH_TIMEOUT(rig.player.batches.size(), 3, 3000);
        QCOMPARE(rig.taken.count(), 1);
    }

    // More than eight changes: what is seen first.
    void manyLayers() {
        Rig rig;
        QMap<QString, Layer> layers;
        for (int i = 0; i < 12; ++i) layers.insert(QString::number(i), at({i * 10, 0, 10, 10}, i < 4 ? 0 : 1, 0, -100 + i));
        rig.overlays.setLayers(layers);
        for (int i = 0; i < 12; ++i) rig.fill(QString::number(i), plain({10, 10}, Qt::red));
        rig.overlays.commit();
        QVERIFY(rig.settled(2));
        QCOMPARE(rig.ops(0).size(), 8);
        for (const QJsonValue &op : rig.ops(0)) QCOMPARE(op.toObject().value("opacity").toDouble(), 1.0);
        QCOMPARE(rig.player.overlays.size(), 12);
        rig.overlays.setLayers({});
        rig.overlays.commit();
        QVERIFY(rig.settled(4));
        QVERIFY(rig.player.overlays.isEmpty());
    }

    // What is not seen goes in slices that one picture of the film has room for.
    void slices() {
        Rig rig;
        rig.overlays.setBudget(100 * 10 * 4);
        rig.overlays.setLayers({{"menu", at({0, 0, 100, 40}, 0)}, {"other", at({200, 0, 100, 40}, 0)}});
        rig.overlays.commit();
        // Each of them as it is, alone.
        QVERIFY(rig.settled(2));
        rig.overlays.setLayers({{"menu", at({0, 0, 100, 40}, 1, 180)}, {"other", at({200, 0, 100, 40}, 0)}});
        rig.fill("menu", plain({100, 40}, Qt::red));
        rig.overlays.commit();
        QVERIFY(rig.settled(6));
        for (int i = 2; i < 6; ++i) {
            QCOMPARE(rig.ops(i).size(), 1);
            QCOMPARE(rig.ops(i).first().toObject().value("rect").toArray(), (QJsonArray{0, (i - 2) * 10, 100, 10}));
            QCOMPARE(rig.ops(i).first().toObject().contains("opacity"), i == 5);
        }
        QCOMPARE(rig.ops(5).first().toObject().value("fade_ms").toInt(), 180);
        // In sight it changes at once,
        rig.fill("menu", plain({100, 40}, Qt::blue));
        rig.overlays.commit();
        QVERIFY(rig.settled(7));
        // unless slices are allowed there.
        Layer sliced = at({0, 0, 100, 40}, 1, 180);
        sliced.sliced = true;
        rig.overlays.setLayers({{"menu", sliced}, {"other", at({200, 0, 100, 40}, 0)}});
        rig.fill("menu", plain({100, 40}, Qt::green));
        rig.fill("other", plain({100, 4}, Qt::green));
        rig.overlays.commit();
        QVERIFY(rig.settled(12));
        QCOMPARE(rig.shown(50, 39), QColor(Qt::green));
        QCOMPARE(rig.player.overlays.value("other").pixels.pixelColor(50, 3), QColor(Qt::green));
    }

    // ---- when it does not take it ----

    void refused_data() {
        QTest::addColumn<QString>("error");
        QTest::newRow("busy") << "busy";
        QTest::newRow("no film") << "no-film";
    }
    void refused() {
        QFETCH(QString, error);
        Rig rig;
        rig.overlays.setLayers({{"a", at({0, 0, 10, 10})}, {"b", at({20, 0, 10, 10})}, {"c", at({40, 0, 10, 10})}});
        for (const char *name : {"a", "b", "c"}) rig.fill(name, plain({10, 10}, Qt::red));
        rig.overlays.commit();
        QVERIFY(rig.settled(1));
        // A change, one that leaves, and one that comes and leaves before it was taken.
        rig.player.refusals.insert("overlay-batch", error);
        rig.overlays.setLayers({{"a", at({0, 0, 10, 10})}, {"c", at({40, 0, 10, 10})}, {"d", at({60, 0, 10, 10})}});
        rig.fill("a", plain({10, 2}, Qt::blue));
        rig.fill("c", plain({10, 2}, Qt::blue));
        rig.fill("d", plain({10, 10}, Qt::blue));
        rig.overlays.commit();
        rig.fill("a", plain({10, 2}, Qt::blue), {0, 5});
        rig.overlays.setLayers({{"a", at({0, 0, 10, 10})}});
        QTRY_VERIFY(!rig.player.refused.isEmpty());
        QCOMPARE(rig.player.refused.first(), error);
        rig.player.refusals.clear();
        QTRY_COMPARE(rig.player.overlays.keys(), QStringList{"a"});
        QTRY_COMPARE(rig.shown(1, 6), QColor(Qt::blue));
        QCOMPARE(rig.shown(1, 1), QColor(Qt::blue));
        QCOMPARE(rig.shown(1, 3), QColor(Qt::red));
    }

    // Other programs have pictures too. What is not seen makes room.
    void noRoom() {
        Rig rig;
        rig.player.roomFor = 250;
        rig.overlays.setLayers({{"bar", at({0, 0, 10, 10}, 0)}, {"stats", at({20, 0, 10, 10}, 0)}});
        rig.overlays.commit();
        QVERIFY(rig.settled(1));
        rig.overlays.setLayers({{"bar", at({0, 0, 10, 10}, 0)}, {"stats", at({20, 0, 10, 10}, 0)}, {"menu", at({0, 20, 10, 10})}});
        rig.fill("menu", plain({10, 10}, Qt::green));
        rig.overlays.commit();
        QTRY_COMPARE(rig.player.overlays.keys(), QStringList{"menu"});
        QCOMPARE(rig.player.refused, QStringList{"too-many"});
        QCOMPARE(rig.shown(5, 25), QColor(Qt::green));
        rig.overlays.setLayers({{"bar", at({0, 0, 10, 10}, 1)}, {"stats", at({20, 0, 10, 10}, 0)}, {"menu", at({0, 20, 10, 10})}});
        rig.overlays.commit();
        QTRY_COMPARE(rig.player.overlays.keys(), (QStringList{"bar", "menu"}));
        // More than there is room for, all in sight.
        rig.overlays.setLayers({{"bar", at({0, 0, 10, 10}, 1)}, {"stats", at({20, 0, 10, 10}, 1)}, {"menu", at({0, 20, 10, 10})}});
        rig.overlays.commit();
        QTRY_COMPARE(rig.player.refused.size(), 2);
    }

    void aPictureThatFailed() {
        Rig rig;
        rig.overlays.setLayers({{"bar", at({0, 0, 10, 10})}});
        rig.fill("bar", plain({10, 10}, Qt::red));
        rig.overlays.commit();
        QVERIFY(rig.settled(1));
        rig.player.tell({{"event", "overlay-failed"}, {"overlay", "nobody"}});
        rig.player.tell({{"event", "overlay-failed"}, {"overlay", "bar"}});
        QTRY_COMPARE_WITH_TIMEOUT(rig.player.batches.size(), 2, 3000);
        QCOMPARE(rig.ops(1).first().toObject().value("cmd").toString(), QStringLiteral("overlay-set"));
    }

    void noFilesLeft() {
        Rig rig;
        rig.overlays.setLayers({{"bar", at({0, 0, 10, 10})}});
        rig.fill("bar", plain({10, 10}, Qt::red));
        {
            NoFiles none;
            rig.overlays.commit();
        }
        QCOMPARE(rig.player.batches.size(), 0);
        QTRY_COMPARE_WITH_TIMEOUT(rig.player.batches.size(), 1, 3000);
    }

    // ---- when it has lost everything ----

    void fromTheStart() {
        Rig rig;
        rig.overlays.setLayers({{"bar", at({0, 0, 10, 10})}, {"scrim", colour({0, 0, 50, 50}, Qt::blue, 1)}});
        rig.fill("bar", plain({10, 10}, Qt::red));
        rig.overlays.commit();
        QVERIFY(rig.settled(1));
        rig.overlays.setSending(false);
        rig.player.overlays.clear();
        rig.overlays.forget();
        rig.fill("bar", plain({5, 10}, Qt::green));
        rig.overlays.commit();
        QTest::qWait(50);
        QCOMPARE(rig.player.batches.size(), 1);
        rig.overlays.setSending(true);
        QVERIFY(rig.settled(2));
        QCOMPARE(rig.shown(1, 1), QColor(Qt::green));
        QCOMPARE(rig.shown(8, 1), QColor(Qt::red));
        QCOMPARE(rig.shown(40, 40), QColor(Qt::blue));
    }

private:
    QTemporaryDir dir_;
};

QTEST_MAIN(TestPlayerOverlays)
#include "tst_playeroverlays.moc"
