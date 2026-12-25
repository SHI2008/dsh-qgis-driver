// Consolidated QGIS tool surface.
//
// Ten tools replace the previous ~54 single-purpose registrations. Each tool
// takes an `action` discriminator plus the parameters that action needs, so a
// model sees one description per object instead of one per operation.
//
// Everything runs through the same transports as before: `run` executes a
// PyQGIS snippet on the QGIS main thread (file channel or REST), `runCmd`
// dispatches a JSON command through /api/cmd.

import { posix, dirname } from 'node:path'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'

const PRELUDE = `
# __DSH_PRELUDE_BEGIN__ 2026-12
import json, os, shutil, sys, tempfile, time, secrets, base64
from qgis.core import (QgsProject, QgsVectorLayer, QgsRasterLayer, QgsWkbTypes,
    QgsSingleBandPseudoColorRenderer, QgsSingleBandGrayRenderer, QgsMultiBandColorRenderer,
    QgsColorRampShader, QgsRasterShader, QgsRasterBandStats, QgsContrastEnhancement,
    QgsCoordinateReferenceSystem, QgsCoordinateTransform, QgsFeatureRequest, QgsFeature,
    QgsGeometry, QgsField, QgsPrintLayout, QgsLayoutItem, QgsLayoutItemMap, QgsLayoutItemMapGrid,
    QgsLayoutItemLabel, QgsLayoutItemLegend, QgsLayoutItemScaleBar, QgsLayoutItemPicture,
    QgsLayoutItemShape, QgsLayoutPoint, QgsLayoutSize, QgsUnitTypes, QgsLayoutExporter,
    QgsFillSymbol, QgsLineSymbol, QgsMarkerSymbol, QgsSingleSymbolRenderer, QgsPalLayerSettings,
    QgsTextFormat, QgsVectorLayerSimpleLabeling, QgsTextBufferSettings, QgsLegendStyle,
    QgsCategorizedSymbolRenderer, QgsGraduatedSymbolRenderer, QgsRendererRange, QgsRuleBasedRenderer,
    QgsRendererCategory, QgsRectangle, QgsMapSettings, QgsMapRendererCustomPainterJob, QgsPointXY, Qgis,
    QgsLayerTreeGroup, QgsLayoutItemPage, QgsExpression, QgsExpressionContext,
    QgsExpressionContextUtils)
from qgis.PyQt.QtGui import QColor, QFont, QFontDatabase, QImage, QPainter
from qgis.PyQt.QtCore import QSize, Qt
prj = QgsProject.instance()
P = json.loads(__PARAMS__)
def _extent_arg(P):
    """[xmin,ymin,xmax,ymax] or the four scalars -> a QgsRectangle (or None).

    A malformed or reversed box is an error, not a silent blank map: QGIS turns a
    negative-width rectangle into an empty one and then renders nothing.
    """
    e = P.get('extent')
    rect = None
    if isinstance(e, (list, tuple)) and len(e) == 4:
        try:
            rect = QgsRectangle(float(e[0]), float(e[1]), float(e[2]), float(e[3]))
        except (TypeError, ValueError):
            raise ValueError('extent needs four numbers [xmin,ymin,xmax,ymax]; got ' + repr(e))
    elif None not in (P.get('xmin'), P.get('ymin'), P.get('xmax'), P.get('ymax')):
        rect = QgsRectangle(float(P['xmin']), float(P['ymin']),
                            float(P['xmax']), float(P['ymax']))
    if rect is not None and (rect.xMinimum() >= rect.xMaximum() or rect.yMinimum() >= rect.yMaximum()):
        raise ValueError('extent needs xmin < xmax and ymin < ymax; got [%g,%g,%g,%g]'
                         % (rect.xMinimum(), rect.yMinimum(), rect.xMaximum(), rect.yMaximum()))
    return rect


def _lim(key='limit', dflt=200, cap=1000):
    """One page-size rule for every list-shaped result."""
    try:
        n = int(P.get(key) or dflt)
    except (TypeError, ValueError):
        n = dflt
    return max(1, min(n, cap))
def _prj_extent():
    """Union of the layer extents, in the project CRS.

    Each layer reports its extent in its own CRS, so a 4326 project with a 3857
    layer would otherwise mix degrees with metres; and a zero width or height is
    enough to make a rectangle empty in QGIS 4, so the pad is per axis.
    """
    ext = None
    pcrs = prj.crs()
    pad = 0.01 if pcrs.isValid() and pcrs.isGeographic() else 100.0
    for lyr in prj.mapLayers().values():
        try:
            e = lyr.extent()
        except Exception:
            continue
        if e is None or e.xMinimum() != e.xMinimum() or e.yMinimum() != e.yMinimum():
            continue
        try:
            lcrs = lyr.crs()
            if lcrs.isValid() and pcrs.isValid() and lcrs != pcrs:
                e = QgsCoordinateTransform(lcrs, pcrs, prj).transformBoundingBox(e)
        except Exception:
            pass
        if e is None or e.isEmpty():
            continue
        if e.width() <= 0:
            e.setXMinimum(e.xMinimum() - pad)
            e.setXMaximum(e.xMaximum() + pad)
        if e.height() <= 0:
            e.setYMinimum(e.yMinimum() - pad)
            e.setYMaximum(e.yMaximum() + pad)
        if ext is None:
            ext = QgsRectangle(e)
        else:
            ext.combineExtentWith(e)
    return None if ext is None or ext.isEmpty() else ext
def _is_page(it):
    """The sheet is a layout item in the scene, but it is not content."""
    return isinstance(it, QgsLayoutItemPage)
def _item_uuid(it):
    """Plain graphics rects have no uuid - skip them, and the sheet too."""
    if _is_page(it):
        return None
    try:
        return it.uuid()
    except AttributeError:
        return None
def _num(v, nd=2):
    """NaN and infinity break JSON: report them as null instead."""
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    if f != f or f in (float('inf'), float('-inf')):
        return None
    return round(f, nd)
def _crs_name(o):
    try:
        return o.crs().authid() or o.crs().description() or None
    except Exception:
        return None
def _layer_kind(l):
    """QGIS 4 also has mesh, point-cloud and tile layers - do not call them raster."""
    if isinstance(l, QgsVectorLayer):
        return 'vector'
    if isinstance(l, QgsRasterLayer):
        return 'raster'
    return l.__class__.__name__.replace('Qgs', '').replace('Layer', '').lower() or 'other'
def _safe_name(name):
    """A layer name is user text; it must not become a path or a traversal."""
    out = ''.join('_' if c in '\\/:*?\"<>|' else c for c in str(name or 'layer'))
    out = out.strip(' .') or 'layer'
    return out[:120]
def _tagged(path, tag):
    """One path for two formats must not mean one file overwrites the other."""
    if not tag:
        return path
    _b, _x = os.path.splitext(path)
    # The extension has to match the bytes: a PDF written into "sheet.png" is a trap.
    return _b + '-' + str(tag) + '.' + str(tag)
def _rect_of(it):
    """positionWithUnits() is what attemptMove() writes back; pos() is not.

    For an item whose reference point is Middle, pos() is the top-left offset and
    feeding it back into attemptMove() moves the item by (-w/2,-h/2).
    """
    try:
        q = it.positionWithUnits()
        x, y = q.x(), q.y()
    except (AttributeError, TypeError):
        q = it.pos()
        x, y = q.x(), q.y()
    r = it.rect()
    return [round(x, 2), round(y, 2), round(r.width(), 2), round(r.height(), 2)]
def _write_vector(l, driver, path):
    """Write a layer without destroying what is already at path on failure.

    A GeoPackage may hold other layers, so the old code's unconditional
    os.remove(path) could delete them before a write that then failed.
    """
    from qgis.core import QgsVectorFileWriter
    # Absolute: a relative path used to hand mkstemp a system-temp dir and then
    # os.replace across volumes, which fails with EXDEV on Windows.
    path = os.path.abspath(path)
    d = os.path.dirname(path)
    if d and not os.path.isdir(d):
        os.makedirs(d, exist_ok=True)
    if os.path.isdir(path):
        raise ValueError('path is a directory: ' + path)
    target = path
    if driver != 'ESRI Shapefile':
        fd, target = tempfile.mkstemp(suffix=os.path.splitext(path)[1], dir=d or None)
        os.close(fd)
        os.remove(target)
    opts = QgsVectorFileWriter.SaveVectorOptions()
    opts.driverName = driver
    opts.fileEncoding = 'UTF-8'
    opts.actionOnExistingFile = QgsVectorFileWriter.CreateOrOverwriteFile
    ret = QgsVectorFileWriter.writeAsVectorFormatV3(l, target, prj.transformContext(), opts)
    if int(ret[0]) != 0:
        if target != path and os.path.exists(target):
            os.remove(target)
        raise ValueError('write failed: ' + str(ret))
    if target != path:
        os.replace(target, path)
    return os.path.getsize(path)
def _ext_of(it):
    """An untouched map frame reports the double maximum, which is not an extent."""
    if not isinstance(it, QgsLayoutItemMap):
        return None
    e = it.extent()
    if abs(e.xMinimum()) > 1e30 or abs(e.xMaximum()) > 1e30:
        return None
    return [round(e.xMinimum(), 4), round(e.yMinimum(), 4),
            round(e.xMaximum(), 4), round(e.yMaximum(), 4)]


def _text_format(font, color=None, base=None):
    """Keep the item's own format and swap only the font (and colour)."""
    tf = base if base is not None else QgsTextFormat()
    if font is not None:
        tf.setFont(font)
    if color is not None:
        tf.setColor(color if isinstance(color, QColor) else QColor(color))
    return tf


def _label_text(t, font, color=None):
    """QgsLayoutItemLabel.setFont/setFontColor are deprecated since 3.40."""
    try:
        t.setTextFormat(_text_format(font, color, t.textFormat()))
        return
    except (AttributeError, TypeError):
        pass
    t.setFont(font)
    if color is not None:
        t.setFontColor(color if isinstance(color, QColor) else QColor(color))


def _scalebar_text(sb, font):
    """QgsLayoutItemScaleBar.setFont is deprecated since 3.40."""
    try:
        sb.setTextFormat(_text_format(font, None, sb.textFormat()))
        return
    except (AttributeError, TypeError):
        pass
    sb.setFont(font)


def _legend_text(lg, style, font):
    """Set a legend component's font, without trusting style() to be a live handle.

    style() hands back a copy, so mutating it changed nothing and the deprecated
    fallback below was never reached. Apply the copy through setStyle() when that
    exists, then read the font back and fall back to setStyleFont() if it did not take.
    """
    want = None
    try:
        st = lg.style(style)
        st.setTextFormat(_text_format(font, None, st.textFormat()))
        setter = getattr(lg, 'setStyle', None)
        if setter is not None:
            setter(style, st)
            got = lg.style(style).textFormat().font()
            if got.family() == font.family() and got.pointSizeF() == font.pointSizeF():
                return
    except (AttributeError, TypeError):
        pass
    lg.setStyleFont(style, font)


def _grid_text(grid, font, color):
    """QgsLayoutItemMapGrid.setAnnotationFont{,Color} are deprecated since 3.40."""
    try:
        grid.setAnnotationTextFormat(_text_format(font, color, grid.annotationTextFormat()))
        return
    except (AttributeError, TypeError):
        pass
    grid.setAnnotationFont(font)
    grid.setAnnotationFontColor(color)


def _legend_sync(lg, follow_project):
    """setAutoUpdateModel is deprecated since 4.0; the sync mode says the same thing."""
    mode = getattr(Qgis, 'LegendSyncMode', None)
    if mode is not None:
        try:
            lg.setSyncMode(mode.AllProjectLayers if follow_project else mode.Manual)
            return
        except (AttributeError, TypeError):
            pass
    lg.setAutoUpdateModel(follow_project)


def _band_stats(prov, band, flags):
    """bandStatistics(int) is deprecated since 3.40; we pass the enum, but 4.4 still warns
    from inside the provider, so the warning is muted for this one call."""
    enum = getattr(Qgis, 'RasterBandStatistic', None)
    want = None
    if enum is not None:
        try:
            if int(flags) & int(QgsRasterBandStats.Min):
                want = enum.Min
            if int(flags) & int(QgsRasterBandStats.Max):
                want = enum.Max if want is None else want | enum.Max
        except (AttributeError, TypeError, ValueError):
            want = None
    import warnings
    with warnings.catch_warnings():
        warnings.simplefilter('ignore', DeprecationWarning)
        return prov.bandStatistics(band, want if want is not None else flags)


def _quiet_png_noise():
    """QGIS opens the target PNG for update while exporting a layout; GDAL 3.11 calls that
    an error even though the file is written correctly. Hide only that one message."""
    try:
        from osgeo import gdal
    except ImportError:
        return None

    def handler(err_class, err_no, err_msg):
        text = err_msg.decode('utf-8', 'replace') if isinstance(err_msg, bytes) else str(err_msg)
        if err_no == 6 and 'does not support update access' in text:
            return
        sys.stderr.write(text)

    gdal.PushErrorHandler(handler)
    return gdal


def _quiet_call(fn):
    """Run an exporter call with the PNG-update message muted, then put GDAL back."""
    gdal = _quiet_png_noise()
    try:
        return fn()
    finally:
        if gdal is not None:
            try:
                gdal.PopErrorHandler()
            except (AttributeError, TypeError):
                pass


def _alg_suggest(want):
    """'native:heatmap' -> the ids it probably meant, so a typo costs one retry."""
    try:
        import difflib
        ids = sorted(a.id() for a in QgsApplication.processingRegistry().algorithms())
    except Exception:
        return ''
    low = str(want or '').strip().lower()
    if not low:
        return ''
    stem = low.split(':')[-1]
    ranked = []
    for i in ids:
        il = i.lower()
        it = il.split(':')[-1]
        if it.startswith(stem) or il.startswith(low):
            # A longer id that starts with the stem is what the caller meant.
            ranked.append((1.0 - abs(len(it) - len(stem)) / float(max(len(it), len(stem), 1)), i))
        elif stem and stem in it:
            ranked.append((0.8 - (len(it) - len(stem)) / 400.0, i))
    if not ranked:
        near = difflib.get_close_matches(low, [i.lower() for i in ids], n=3, cutoff=0.75)
        if not near:
            return ' - no algorithm id is close to it; action=list keyword=%s shows what exists' % stem
        return ' - did you mean %s? action=list keyword=%s shows what exists' % (
            ', '.join(near), stem)
    ranked.sort(key=lambda h: (-h[0], h[1]))
    return ' - did you mean %s? action=list keyword=%s shows what exists' % (
        ', '.join([i for _, i in ranked[:3]]), stem)


def _require_gui(what):
    """Stop before a Qt call that can only block: an offscreen session has no frame to grab."""
    from qgis.core import QgsApplication
    _plat = QgsApplication.platformName() if QgsApplication.instance() is not None else ''
    if iface is None or _plat in ('offscreen', 'minimal', '') or not _plat:
        raise RuntimeError(what + ' needs a visible QGIS window; this instance runs headless (Qt platform "'
                           + (_plat or 'none') + '"), so use action=render - it draws the same map '
                           'without a window')
def _snap_state():
    """The part of the project a structure undo can put back: layers, layouts, items."""
    layers = {}
    root = prj.layerTreeRoot()
    for lid, lyr in prj.mapLayers().items():
        node = root.findLayer(lid) if root is not None else None
        layers[lid] = {'name': lyr.name(),
                       'visible': bool(node.itemVisibilityChecked()) if node is not None else None}
    layouts = {}
    for lay in prj.layoutManager().layouts():
        items = {}
        for it in lay.items():
            uuid = _item_uuid(it)
            if uuid is None:
                continue
            items[uuid] = {
                'kind': it.__class__.__name__,
                'rect': _rect_of(it),
                'extent': _ext_of(it),
            }
        layouts[lay.name()] = items
    return {'layers': layers, 'layouts': layouts}
def _snaps():
    """The ring buffer lives in the interpreter namespace, which outlives calls."""
    global _SNAPS
    try:
        return _SNAPS
    except NameError:
        _SNAPS = []
        return _SNAPS
def _snap_take(label):
    """Called before every project-mutating tool call: keeps the last 10 states."""
    ring = _snaps()
    ring.append({'label': str(label), 'at': time.time(), 'state': _snap_state()})
    del ring[:-10]
    return len(ring)
def _snaps_count():
    return len(_snaps())
def io_open(path):
    return open(path, 'r', encoding='utf-8', errors='ignore')
_OUT = os.path.join(tempfile.gettempdir(), 'dsh-qgis-driver')
try:
    os.makedirs(_OUT, exist_ok=True)
except Exception:
    pass
def _font_count():
    # 0 means the Qt font database is empty: every glyph draws as a box, and the
    # exporter still reports success, so the artifact looks fine until you open it.
    try:
        return len(QFontDatabase.families())
    except Exception:
        return -1


def _publish(src, ext):
    if _font_count() == 0:
        raise RuntimeError('this QGIS process loaded no fonts (QFontDatabase has 0 families),'
                           ' so every label would come out as a black box. QGIS runs on the GUI'
                           ' platform here; a second QGIS started with QT_QPA_PLATFORM=offscreen'
                           ' has no fonts - set QT_QPA_FONTDIR instead, or render through this driver.')
    name = 'qgis_%d_%s.%s' % (int(time.time() * 1000), secrets.token_hex(4), ext)
    dst = os.path.join(_OUT, name)
    shutil.copyfile(src, dst)
    return dst

def _names(items, n=8):
    names = []
    for it in items[:n]:
        try:
            names.append(it.name())
        except Exception:
            pass
    return ', '.join(names) + (' ...' if len(items) > n else '')

def L(name):
    ls = prj.mapLayersByName(name)
    if ls:
        return ls[0]
    found = prj.mapLayer(str(name))
    if found is not None:
        return found
    raise ValueError('layer not found: %s (have: %s)' % (name, _names(list(prj.mapLayers().values()))))

def MM():
    return QgsUnitTypes.LayoutMillimeters

def LAYOUT(name):
    lay = prj.layoutManager().layoutByName(name)
    if lay is None:
        raise ValueError('layout not found: %s (have: %s)' % (name, _names(list(prj.layoutManager().layouts()))))
    return lay

def rect_of(it):
    return _rect_of(it)

def first_map(lay):
    maps = [it for it in lay.items() if isinstance(it, QgsLayoutItemMap)]
    return maps[0] if maps else None

def color(hex_value, default):
    return QColor(hex_value or default)
# __DSH_PRELUDE_END__
`;

const PROJECT_BODY = {
  info: `
pg = prj
result = {
    'file': prj.fileName(),
    'title': prj.title(),
    'crs': prj.crs().authid() or prj.crs().description(),
    'extent': (lambda e: [round(e.xMinimum(), 1), round(e.yMinimum(), 1),
                          round(e.xMaximum(), 1), round(e.yMaximum(), 1)] if e is not None else None)(_prj_extent()),
    'layers': [{'id': l.id(), 'name': l.name(), 'type': 'Vector' if l.type() == 0 else 'Raster'} for l in prj.mapLayers().values()],
    'layouts': [l.name() for l in prj.layoutManager().layouts()],
    'undo_steps': _snaps_count(),
    'qgis': Qgis.QGIS_VERSION,
}`,
  undo: `
ring = _snaps()
if not ring:
    raise ValueError('nothing to undo: no project write has been recorded since this instance started')
try:
    steps = max(1, int(P.get('steps') or 1))
except (TypeError, ValueError):
    steps = 1
steps = min(steps, len(ring))
snap = ring[-steps]
want_layers = snap['state']['layers']
want_layouts = snap['state']['layouts']
removed_layers = []
for lid, lyr in list(prj.mapLayers().items()):
    if lid not in want_layers:
        removed_layers.append(lyr.name())
        prj.removeMapLayer(lid)
manager = prj.layoutManager()
removed_layouts = []
for lay in list(manager.layouts()):
    if lay.name() not in want_layouts:
        removed_layouts.append(lay.name())
        manager.removeLayout(lay)
removed_items = []
restored = []
skipped = []
for lid, lyr in prj.mapLayers().items():
    _want = want_layers.get(lid)
    if not _want or _want.get('visible') is None:
        continue
    _node = prj.layerTreeRoot().findLayer(lid)
    if _node is not None and bool(_node.itemVisibilityChecked()) != bool(_want['visible']):
        _node.setItemVisibilityChecked(bool(_want['visible']))
        restored.append('%s visibility' % lyr.name())
for lay in manager.layouts():
    want = want_layouts.get(lay.name())
    if want is None:
        continue
    for it in list(lay.items()):
        uuid = _item_uuid(it)
        if uuid is None or uuid in want:
            continue
        removed_items.append('%s:%s' % (lay.name(), it.__class__.__name__.replace('QgsLayoutItem', '').lower()))
        lay.removeLayoutItem(it)
    for it in lay.items():
        w = want.get(_item_uuid(it))
        if w is None:
            continue
        cur = _rect_of(it)
        if cur != w['rect']:
            try:
                it.attemptMove(QgsLayoutPoint(w['rect'][0], w['rect'][1], QgsUnitTypes.LayoutMillimeters))
                it.attemptResize(QgsLayoutSize(w['rect'][2], w['rect'][3], QgsUnitTypes.LayoutMillimeters))
                restored.append('%s item rect' % lay.name())
            except Exception as exc:
                skipped.append('%s item rect (%s)' % (lay.name(), exc))
        if w.get('extent') and isinstance(it, QgsLayoutItemMap):
            if _ext_of(it) != w['extent']:
                try:
                    it.zoomToExtent(QgsRectangle(*w['extent']))
                    it.invalidateCache()
                    restored.append('%s map extent' % lay.name())
                except Exception as exc:
                    skipped.append('%s map extent (%s)' % (lay.name(), exc))
del ring[-steps:]
result = {
    'undone': {'label': snap['label'], 'age_s': round(time.time() - snap['at'], 1),
               'layers_removed': removed_layers, 'layouts_removed': removed_layouts,
               'items_removed': removed_items, 'restored': restored, 'skipped': skipped[:5]},
    'snapshots_left': len(ring),
    'not_undone': ('feature, attribute, style, CRS and visibility edits are not reverted, and '
                   'nothing written to disk is removed - only layers, layouts and item geometry'),
}`,
  open: `
path = P.get('path')
if not path or not os.path.isfile(path):
    raise ValueError('no project file at ' + str(path) + ' - pass an existing .qgs or .qgz path')
_prev = prj.fileName()
if not prj.read(path):
    # read() rebinds fileName even when it fails, so a later save() would write the
    # still-loaded old project to the missing path.
    prj.setFileName(_prev)
    raise ValueError('could not read a QGIS project from ' + path)
result = {'opened': True, 'layers': len(prj.mapLayers()), 'file': prj.fileName()}`,
  save: `
path = P.get('path') or prj.fileName()
if not path:
    raise ValueError('project not saved yet: pass path')
result = {'saved': bool(prj.write(path)), 'file': path}`,
  set_crs: `
_ck = P.get('crs_file')
if _ck:
    if not os.path.isfile(_ck):
        raise ValueError('no such crs_file: ' + str(_ck))
    with open(_ck, encoding='utf-8', errors='replace') as _fh:
        _wkt = _fh.read().strip()
    crs = QgsCoordinateReferenceSystem()
    crs.createFromWkt(_wkt)
    if not crs.isValid():
        raise ValueError('crs_file is not WKT: ' + str(_ck))
else:
    if not P.get('crs'):
        raise ValueError('set_crs needs crs (EPSG:3857) or crs_file (a .prj/.wkt with WKT)')
    crs = QgsCoordinateReferenceSystem(P['crs'])
    if not crs.isValid():
        raise ValueError('invalid crs: ' + str(P.get('crs')))
prj.setCrs(crs)
result = {'crs': crs.authid() or crs.description()}`,
  save_as: `
path = P.get('path')
if not path:
    raise ValueError('path is required for save_as')
ok = prj.write(path)
result = {'saved': bool(ok), 'path': path, 'layers': len(prj.mapLayers())}`,

};

const LAYER_BODY = {
  list: `
_all = [{'id': l.id(), 'name': l.name(), 'kind': _layer_kind(l),
         'crs': _crs_name(l),
         'feature_count': l.featureCount() if isinstance(l, QgsVectorLayer) else None} for l in prj.mapLayers().values()]
_nlim = _lim()
result = {'count': min(len(_all), _nlim), 'total': len(_all), 'truncated': len(_all) > _nlim, 'layers': _all[:_nlim]}`,
  info: `
l = L(P['layer'])
e = l.extent()
d = {'name': l.name(), 'valid': l.isValid(), 'kind': _layer_kind(l), 'crs': _crs_name(l),
     'extent': [_num(e.xMinimum(), 1), _num(e.yMinimum(), 1),
                _num(e.xMaximum(), 1), _num(e.yMaximum(), 1)]}
if isinstance(l, QgsVectorLayer):
    d.update({'type': 'vector', 'geometry': QgsWkbTypes.displayString(l.wkbType()),
              'feature_count': l.featureCount(),
              'fields': [{'name': f.name(), 'type': f.typeName()} for f in l.fields()]})
elif isinstance(l, QgsRasterLayer):
    d.update({'type': 'raster', 'bands': l.bandCount(), 'width': l.width(), 'height': l.height(),
              'cell_size': [_num(l.rasterUnitsPerPixelX(), 6), _num(l.rasterUnitsPerPixelY(), 6)]})
    # Mean is only filled in when it is asked for; without the flag it reads 0.
    st = _band_stats(l.dataProvider(), 1,
                     QgsRasterBandStats.Min | QgsRasterBandStats.Max | QgsRasterBandStats.Mean)
    d['band1_stats'] = {'min': _num(st.minimumValue, 3), 'max': _num(st.maximumValue, 3),
                        'mean': _num(st.mean, 3)}
else:
    d.update({'type': 'other', 'note': 'this layer kind has no bands or features - see action=list'})
result = d`,
  fields: `
l = L(P['layer'])
if not isinstance(l, QgsVectorLayer):
    raise ValueError('fields needs a vector layer; ' + l.name() + ' is ' + _layer_kind(l))
result = [{'name': f.name(), 'type': f.typeName(), 'alias': f.alias()} for f in l.fields()]`,
  add: `
# Suppress the "unknown CRS" prompt: a modal dialog would block the QGIS event
# loop (the live driver polls from a timer) and hang every later tool call.
# The "unknown CRS" prompt is modal, and a modal dialog blocks the event loop the
# driver polls from - but the switch must not outlive this call either: it is the
# user's profile setting, not ours. Put it back afterwards.
_s = None
_prev_behaviour = None
_prev_crs = None
try:
    from qgis.core import QgsSettings
    _s = QgsSettings()
    _prev_behaviour = _s.value('/Projections/defaultBehaviour')
    _prev_crs = _s.value('/Projections/layerDefaultCrs')
    _s.setValue('/Projections/defaultBehaviour', 'useProject')
    if not _prev_crs:
        _s.setValue('/Projections/layerDefaultCrs', 'EPSG:4326')
except Exception:
    _s = None
path = P['path']
prov = P.get('provider') or 'auto'
name = P.get('name') or os.path.splitext(os.path.basename(path))[0]
candidates = [prov] if prov != 'auto' else ['ogr', 'gdal']
l = None
try:
    for c in candidates:
        cand = QgsVectorLayer(path, name, c) if c == 'ogr' else QgsRasterLayer(path, name, c)
        if cand.isValid():
            l = cand
            break
finally:
    if _s is not None:
        _s.setValue('/Projections/defaultBehaviour', _prev_behaviour if _prev_behaviour is not None else 'prompt')
        if not _prev_crs:
            _s.remove('/Projections/layerDefaultCrs')
if l is None:
    raise ValueError('cannot load: ' + path)
_cf = P.get('crs_file')
if _cf and os.path.isfile(_cf):
    _c = QgsCoordinateReferenceSystem()
    with io_open(_cf) as _fh:
        _wkt = _fh.read()
    _c.createFromWkt(_wkt)
    if _c.isValid():
        l.setCrs(_c)
        if P.get('set_project'):
            prj.setCrs(_c)
prj.addMapLayer(l)
result = {'id': l.id(), 'name': l.name(), 'type': 'Vector' if isinstance(l, QgsVectorLayer) else 'Raster',
          'crs': l.crs().authid() or l.crs().description(),
          'feature_count': l.featureCount() if isinstance(l, QgsVectorLayer) else None}`,
  create: `
gt = (P.get('geometry_type') or 'point').lower()
uri_geom = {'point': 'Point', 'line': 'LineString', 'polygon': 'Polygon'}.get(gt, 'Point')
crs = P.get('crs') or 'EPSG:4326'
fields = P.get('fields') or []
uri = uri_geom + '?crs=' + crs
for f in fields:
    _nm = str(f['name'])
    if not _nm or any(ch in _nm for ch in '&:?='):
        raise ValueError('field names go into the layer URI, so %r is not usable;'
                         ' use letters, digits and underscores' % (_nm,))
    uri += '&field=' + _nm + ':' + str(f.get('type') or 'string')
l = QgsVectorLayer(uri, P['name'], 'memory')
if not l.isValid():
    raise ValueError('cannot create memory layer')
prj.addMapLayer(l)
result = {'id': l.id(), 'name': l.name(), 'uri': uri, 'fields': [f.name() for f in l.fields()]}`,
  remove: `
l = L(P['layer'])
prj.removeMapLayer(l.id())
result = {'removed': P['layer'], 'layers': len(prj.mapLayers()),
          'note': 'removal cannot be undone: re-add the source file if you need it back'}`,
  visibility: `
l = L(P['layer'])
want = bool(P.get('visible', True))
node = prj.layerTreeRoot().findLayer(l.id())
changed = False
if node is not None:
    changed = bool(node.itemVisibilityChecked()) != want
    node.setItemVisibilityChecked(want)
result = {'layer': l.name(), 'visible': want, 'changed': changed}
if node is None:
    result['note'] = 'this layer is not in the layer tree, so nothing changed'`,
  crs: `
l = L(P['layer'])
crs = QgsCoordinateReferenceSystem(P['crs'])
if not crs.isValid():
    raise ValueError('invalid crs: ' + str(P.get('crs')))
l.setCrs(crs)
if P.get('set_project'):
    prj.setCrs(crs)
result = {'layer': l.name(), 'crs': crs.authid() or crs.description(),
          'project_crs': prj.crs().authid() or prj.crs().description()}`,
  style: `
l = L(P['layer'])
if not isinstance(l, QgsVectorLayer):
    raise ValueError('only vector layers are supported')
sym = None
try:
    _rd = l.renderer()
    if _rd is not None:
        sym = _rd.symbol().clone()
except Exception:
    sym = None
if sym is None:
    sym = QgsMarkerSymbol() if l.geometryType() == 0 else (
        QgsLineSymbol() if l.geometryType() == 1 else QgsFillSymbol())
changed = []
c = P.get('color')
if c:
    for sl in sym.symbolLayers():
        sl.setColor(QColor(c))
    changed.append('color')
op = P.get('opacity')
if op is not None:
    sym.setOpacity(float(op)); changed.append('opacity')
sz = P.get('size')
wd = P.get('width')
missed = []
if sz is not None:
    # The schema offers size/width, so a point layer has to resize too: reporting
    # only "color, opacity" made a successful call look like a no-op on the map.
    hit = False
    for _sl2 in sym.symbolLayers():
        if hasattr(_sl2, 'setSize'):
            _sl2.setSize(float(sz))
            hit = True
    if hit:
        changed.append('size')
    else:
        missed.append('size')
if wd is not None:
    hit = False
    for _sl3 in sym.symbolLayers():
        if hasattr(_sl3, 'setWidth'):
            _sl3.setWidth(float(wd))
            hit = True
    if hit:
        changed.append('width')
    else:
        missed.append('width')
if not changed and missed:
    raise ValueError('this symbol ignores ' + ', '.join(missed) + '; try action=symbol to'
                     ' rebuild it from scratch, or set color/opacity instead')
l.setRenderer(QgsSingleSymbolRenderer(sym))
l.triggerRepaint()
result = {'layer': l.name(), 'changed': changed, 'color': c, 'opacity': sym.opacity(),
          'size': sz if 'size' in changed else None, 'width': wd if 'width' in changed else None}
if missed:
    result['ignored'] = missed`,
  classify: `
l = L(P['layer'])
if not isinstance(l, QgsVectorLayer):
    raise ValueError('classify needs a vector layer; ' + l.name() + ' is ' + _layer_kind(l)
                     + ' - use raster_style for rasters')
field = P['field']
if l.fields().indexOf(field) < 0:
    raise ValueError('field not found: %s (fields: %s) - action=fields lists them with their types'
                     % (field, _names(list(l.fields())) or 'none'))
mode = str(P.get('mode') or 'categorized').strip().lower()
if mode not in ('categorized', 'graduated'):
    raise ValueError('classify mode must be categorized or graduated; got ' + str(P.get('mode')))
colors = P.get('colors') or []
def col(i, default):
    return QColor(colors[i] if i < len(colors) else default)
# The category value must keep the field's own type: a category stored as the string
# '1.0' never equals the double 1.0, so the layer renders empty while the legend
# cheerfully lists every class. Keep the raw value, label it as text.
def _sym(i):
    """A symbol of the layer's own geometry, so points stay visible."""
    c = col(i, '#e6194b').name()
    gtype = l.geometryType()
    if gtype == QgsWkbTypes.PointGeometry:
        return QgsMarkerSymbol.createSimple({'name': 'circle', 'size': '2.2', 'color': c})
    if gtype == QgsWkbTypes.LineGeometry:
        return QgsLineSymbol.createSimple({'color': c, 'width': '0.6'})
    return QgsFillSymbol.createSimple({'color': c, 'outline_color': c})

if mode == 'categorized':
    seen, pairs = set(), []
    for f in l.getFeatures():
        v = f[field]
        if v is None:
            continue
        key = str(v)
        if key in seen:
            continue
        seen.add(key)
        pairs.append((v, key))
    values = [k for _, k in pairs]
    cats = [QgsRendererCategory(v, _sym(i), k) for i, (v, k) in enumerate(pairs)]
    l.setRenderer(QgsCategorizedSymbolRenderer(field, cats))
    result = {'layer': l.name(), 'mode': mode, 'classes': len(cats), 'values': values}
else:
    try:
        n = int(P.get('classes') or 5)
    except (TypeError, ValueError):
        raise ValueError('classes must be a number between 2 and 32; got ' + str(P.get('classes')))
    if not 2 <= n <= 32:
        raise ValueError('classes must be between 2 and 32; got ' + str(n))
    if l.featureCount() <= 0:
        raise ValueError('graduated needs values to bin, and ' + l.name() + ' is empty; '
                         'add features first, or use mode=categorized')
    _lo, _hi = l.minimumValue(l.fields().indexOf(field)), l.maximumValue(l.fields().indexOf(field))
    try:
        lo, hi = float(_lo), float(_hi)
    except (TypeError, ValueError):
        raise ValueError('graduated needs a numeric field; ' + field + ' holds ' + str(_lo)
                         + ' - use mode=categorized for text')
    if hi <= lo:
        # a field with one distinct value cannot be binned: one class says more than five
        n = 1
    step = (hi - lo) / n if hi > lo else 1.0
    ranges = []
    start = col(0, '#eef4e4')
    endc = col(n - 1, '#3f6634')
    for i in range(n):
        a, b = lo + step * i, lo + step * (i + 1)
        t = i / max(n - 1, 1)
        c = QColor(int(start.red() + (endc.red() - start.red()) * t),
                   int(start.green() + (endc.green() - start.green()) * t),
                   int(start.blue() + (endc.blue() - start.blue()) * t))
        hue = QColor(int(start.red() + (endc.red() - start.red()) * t),
                     int(start.green() + (endc.green() - start.green()) * t),
                     int(start.blue() + (endc.blue() - start.blue()) * t))
        if l.geometryType() == QgsWkbTypes.PointGeometry:
            sym = QgsMarkerSymbol.createSimple({'name': 'circle', 'size': '2.2',
                                                'color': hue.name()})
        elif l.geometryType() == QgsWkbTypes.LineGeometry:
            sym = QgsLineSymbol.createSimple({'color': hue.name(), 'width': '0.6'})
        else:
            sym = QgsFillSymbol.createSimple({'color': hue.name()})
        ranges.append(QgsRendererRange(a, b, sym, '%.0f–%.0f' % (a, b)))
    l.setRenderer(QgsGraduatedSymbolRenderer(field, ranges))
    result = {'layer': l.name(), 'mode': mode, 'classes': n, 'min': round(lo, 1), 'max': round(hi, 1)}`,
  labels: `
l = L(P['layer'])
if P.get('enabled') is False:
    l.setLabelsEnabled(False)
    result = {'layer': l.name(), 'labels': False}
else:
    _fld = P.get('field')
    if not _fld:
        raise ValueError('labels needs field: the attribute to draw; action=fields lists them')
    if l.fields().indexOf(_fld) < 0:
        raise ValueError('field not found: %s (fields: %s) - action=fields lists them'
                         % (_fld, _names(list(l.fields())) or 'none'))
    ps = QgsPalLayerSettings()
    ps.fieldName = _fld
    tf = QgsTextFormat()
    tf.setFont(QFont(P.get('family') or 'Microsoft YaHei', int(P.get('size') or 8)))
    tf.setSize(float(P.get('size') or 8))
    tf.setColor(QColor(P.get('color') or '#000000'))
    b = float(P.get('buffer_size') or 0)
    if b > 0:
        buf = QgsTextBufferSettings()
        buf.setEnabled(True); buf.setSize(b); buf.setColor(QColor(P.get('buffer_color') or '#ffffff'))
        tf.setBuffer(buf)
    ps.setFormat(tf)
    placement = {'around_point': QgsPalLayerSettings.AroundPoint,
                 'over_point': QgsPalLayerSettings.OverPoint,
                 'line': QgsPalLayerSettings.Line,
                 'horizontal': QgsPalLayerSettings.Horizontal,
                 'curved': QgsPalLayerSettings.Curved}.get(P.get('placement') or 'around_point')
    ps.placement = placement
    l.setLabeling(QgsVectorLayerSimpleLabeling(ps))
    l.setLabelsEnabled(True)
    l.triggerRepaint()
    result = {'layer': l.name(), 'labels': True, 'field': _fld}`,
  reproject: `
src = L(P['layer'])
if not isinstance(src, QgsVectorLayer):
    raise ValueError('reproject needs a vector layer; ' + src.name() + ' is ' + _layer_kind(src))
dst = QgsCoordinateReferenceSystem(P['target_crs'])
if not dst.isValid():
    raise ValueError('invalid crs: ' + str(P.get('target_crs')))
name = P.get('output_name') or (src.name() + '_reprojected')
wkt = QgsWkbTypes.displayString(src.wkbType())
ml = QgsVectorLayer('%s?crs=%s' % (wkt.split(' ')[0] if wkt else 'Point', dst.authid()), name, 'memory')
ml.dataProvider().addAttributes(list(src.fields()))
ml.updateFields()
xf = QgsCoordinateTransform(src.crs(), dst, prj)
feats, failed = [], 0
for f in src.getFeatures():
    g = QgsGeometry(f.geometry())
    ok = True
    try:
        if g.transform(xf) != 0:
            ok = False
    except Exception:
        ok = False
    if not ok:
        failed += 1
        continue
    nf = QgsFeature(ml.fields())
    nf.setGeometry(g)
    nf.setAttributes(f.attributes())
    feats.append(nf)
ml.dataProvider().addFeatures(feats)
ml.updateExtents()
prj.addMapLayer(ml)
result = {'name': name, 'crs': dst.authid(), 'feature_count': ml.featureCount()}
if failed:
    result['skipped'] = failed
    result['note'] = 'features whose geometry could not be transformed were left out'`,
  export: `
l = L(P['layer'])
if not isinstance(l, QgsVectorLayer):
    raise ValueError('only vector layers can be exported; ' + l.name() + ' is ' + _layer_kind(l))
fmt = (P.get('format') or os.path.splitext(P.get('path') or '')[1].lstrip('.').lower() or 'geojson')
fmt = 'geojson' if fmt == 'json' else fmt
driver = {'gpkg': 'GPKG', 'geojson': 'GeoJSON', 'shp': 'ESRI Shapefile', 'csv': 'CSV'}.get(fmt)
if not driver:
    raise ValueError('unsupported format: ' + fmt + ' - one of gpkg, geojson, shp, csv')
path = P.get('path')
if not path:
    # No path means "just give me a file": the layer name is unique enough, and a call
    # that forgot the path should not fail when the answer is obvious.
    _ext = {'gpkg': '.gpkg', 'geojson': '.geojson', 'shp': '.shp', 'csv': '.csv'}[fmt]
    _dir = os.path.join(os.environ.get('TEMP') or tempfile.gettempdir(), 'dsh-qgis-driver')
    if not os.path.isdir(_dir):
        os.makedirs(_dir, exist_ok=True)
    path = os.path.join(_dir, _safe_name(l.name()) + _ext)
_bytes = _write_vector(l, driver, path)
result = {'path': path, 'file_path': path, 'format': fmt, 'bytes': _bytes}`,
  export_table: `
l = L(P['layer'])
if not isinstance(l, QgsVectorLayer):
    raise ValueError('export_table needs a vector layer; ' + l.name() + ' is ' + _layer_kind(l))
fields = [f.name() for f in l.fields()]
rows = [[f[n] for n in fields] for f in l.getFeatures()]
def _cell(v):
    if v is None or isinstance(v, (int, bool, str)):
        return v
    if isinstance(v, float):
        return _num(v, 10)
    if isinstance(v, (bytes, bytearray)):
        return base64.b64encode(bytes(v)).decode('ascii')
    _iso = getattr(v, 'isoformat', None)
    if callable(_iso):
        return _iso()
    return str(v)
fmt = (P.get('format') or os.path.splitext(P.get('path') or '')[1].lstrip('.').lower() or 'csv')
path = P.get('path')
if fmt in ('gpkg', 'geojson', 'shp'):
    if not path:
        _ext = {'gpkg': '.gpkg', 'geojson': '.geojson', 'shp': '.shp'}[fmt]
        path = os.path.join(_OUT, _safe_name(l.name()) + _ext)
    _bytes = _write_vector(l, {'gpkg': 'GPKG', 'geojson': 'GeoJSON', 'shp': 'ESRI Shapefile'}[fmt], path)
    result = {'path': path, 'file_path': path, 'format': fmt, 'rows': len(rows), 'bytes': _bytes}
elif fmt == 'json':
    data = {'fields': fields, 'rows': [[_cell(v) for v in r] for r in rows]}
    if path:
        _d = os.path.dirname(path)
        if _d and not os.path.isdir(_d):
            os.makedirs(_d, exist_ok=True)
        with open(path, 'w', encoding='utf-8') as fh:
            fh.write(json.dumps(data, ensure_ascii=False, default=str))
        result = {'path': path, 'file_path': path, 'format': 'json', 'rows': len(rows), 'columns': fields}
    else:
        result = {'fields': fields, 'rows': data['rows'][:10000], 'truncated': len(rows) > 10000}
elif fmt == 'csv':
    if not path:
        path = os.path.join(_OUT, _safe_name(l.name()) + '.csv')
        _hint = 'no path given, so this went to a temp file - pass path to choose the name'
    else:
        _hint = None
    _d = os.path.dirname(path)
    if _d and not os.path.isdir(_d):
        os.makedirs(_d, exist_ok=True)
    import csv
    with open(path, 'w', encoding='utf-8-sig', newline='') as fh:
        w = csv.writer(fh)
        w.writerow(fields)
        w.writerows([[_cell(v) for v in r] for r in rows])
    result = {'path': path, 'file_path': path, 'format': 'csv', 'rows': len(rows), 'columns': fields}
    if _hint:
        result['hint'] = _hint
else:
    raise ValueError('unsupported format: ' + fmt + ' - one of csv, json, gpkg, geojson, shp')`,
  style_multi: `
lyr = L(P['layer'])
if not isinstance(lyr, QgsVectorLayer):
    raise ValueError('style_multi needs a vector layer; a raster takes action=raster_style '
                     '(band, colors, classes)')
fld = P.get('field')
if not fld or lyr.fields().indexOf(fld) < 0:
    raise ValueError('field not found: ' + str(fld))
vals = []
for f in lyr.getFeatures():
    v = f[fld]
    if v not in vals:
        vals.append(v)
    if len(vals) >= 60:
        break
gt = lyr.geometryType()
palette = P.get('colors') or ['#c0392b', '#e67e22', '#f1c40f', '#27ae60', '#2980b9', '#8e44ad', '#16a085', '#d35400']
def _sym(i, v):
    hexc = palette[i % len(palette)]
    if gt == 0:
        return QgsMarkerSymbol.createSimple({'name': 'circle', 'size': str(P.get('size') or 3),
                                             'color': hexc, 'outline_color': '#ffffff', 'outline_width': '0.3'})
    if gt == 1:
        return QgsLineSymbol.createSimple({'color': hexc, 'width': str(P.get('width') or 0.6)})
    return QgsFillSymbol.createSimple({'color': hexc, 'outline_color': P.get('outline_color') or '#555555',
                                       'outline_width': '0.2'})
cats = [QgsRendererCategory(v, _sym(i, v), str(v)) for i, v in enumerate(vals)]
lyr.setRenderer(QgsCategorizedSymbolRenderer(fld, cats))
lyr.triggerRepaint()
result = {'layer': lyr.name(), 'field': fld, 'classes': len(cats), 'values': [str(v) for v in vals[:30]]}
if len(vals) >= 60:
    result['truncated'] = True
    result['note'] = 'stopped at 60 classes; pass colors to control the palette, or use style_rule for the long tail'`,
  style_rule: `
lyr = L(P['layer'])
rules = P.get('rules') or []
if not rules:
    raise ValueError('rules is required: [{expression, label, color, width, size}]')
gt = lyr.geometryType()
def _sym(r):
    hexc = r.get('color') or '#c0392b'
    if gt == 0:
        return QgsMarkerSymbol.createSimple({'name': 'circle', 'size': str(r.get('size') or 3), 'color': hexc,
                                             'outline_color': '#ffffff', 'outline_width': '0.3'})
    if gt == 1:
        return QgsLineSymbol.createSimple({'color': hexc, 'width': str(r.get('width') or 0.6)})
    return QgsFillSymbol.createSimple({'color': hexc, 'outline_color': r.get('outline_color') or '#555555',
                                       'outline_width': '0.2'})
for i, r in enumerate(rules):
    e = QgsExpression(r.get('expression') or 'TRUE')
    if not e.isValid():
        raise ValueError('rule %d has an expression that does not parse: %s (%s)'
                         % (i, r.get('expression'), e.parserErrorString().strip()))
root_rule = QgsRuleBasedRenderer.Rule(None)
for r in rules:
    root_rule.appendChild(QgsRuleBasedRenderer.Rule(_sym(r), 0, 0, r.get('expression') or 'TRUE', r.get('label') or ''))
lyr.setRenderer(QgsRuleBasedRenderer(root_rule))
lyr.triggerRepaint()
result = {'layer': lyr.name(), 'rules': len(rules), 'labels': [r.get('label') or r.get('expression') for r in rules]}`,
  symbol: `
lyr = L(P['layer'])
rd = lyr.renderer()
if rd is None or not hasattr(rd, 'symbol'):
    raise ValueError('layer has no single symbol renderer')
sym = rd.symbol().clone()
def tune(sl):
    try:
        if P.get('size') is not None:
            sl.setSize(float(P['size']))
    except Exception:
        pass
    try:
        if P.get('width') is not None:
            sl.setWidth(float(P['width']))
    except Exception:
        pass
    try:
        if P.get('color'):
            sl.setColor(QColor(P['color']))
    except Exception:
        pass
    try:
        if P.get('outline_color'):
            sl.setStrokeColor(QColor(P['outline_color']))
    except Exception:
        pass
    try:
        if P.get('outline_width') is not None:
            sl.setStrokeWidth(float(P['outline_width']))
    except Exception:
        pass
    try:
        sub = sl.subSymbol()
    except Exception:
        sub = None
    if sub is not None:
        tune(sub)
for sl in sym.symbolLayers():
    tune(sl)
lyr.setRenderer(QgsSingleSymbolRenderer(sym))
lyr.triggerRepaint()
result = {'layer': lyr.name(), 'size': P.get('size'), 'width': P.get('width'), 'color': P.get('color'),
          'outline_color': P.get('outline_color'), 'outline_width': P.get('outline_width')}`,
  annotate: `
src = L(P['layer'])
fld = P.get('field')
label_field = P.get('label_field') or fld or (src.fields()[0].name() if src.fields() else '')
mem = QgsVectorLayer('Point?crs=' + (src.crs().toWkt() if src.crs().isValid() else 'EPSG:4326') + '&field=text:string(120)',
                     (P.get('name') or (src.name() + '_annotation')), 'memory')
prov = mem.dataProvider()
feats = []
for f in src.getFeatures():
    g = f.geometry()
    if g is None or g.isEmpty():
        continue
    c = g.centroid()
    nf = QgsFeature(); nf.setGeometry(c)
    nf.setAttributes([str(f[label_field]) if label_field else ''])
    feats.append(nf)
prov.addFeatures(feats)
mem.updateExtents()
prj.addMapLayer(mem)
ps = QgsPalLayerSettings(); ps.fieldName = 'text'
tf = QgsTextFormat(); tf.setFont(QFont(P.get('family') or 'Microsoft YaHei')); tf.setSize(int(P.get('size') or 8))
buf = QgsTextBufferSettings(); buf.setEnabled(True); buf.setSize(0.8); buf.setColor(QColor('white')); tf.setBuffer(buf)
ps.setFormat(tf)
mem.setLabeling(QgsVectorLayerSimpleLabeling(ps)); mem.setLabelsEnabled(True); mem.triggerRepaint()
result = {'layer': mem.name(), 'features': len(feats), 'label_field': label_field}`,
  raster_style: `
_name = P.get('layer') or P.get('name')
rl = None
for _l in prj.mapLayers().values():
    if isinstance(_l, QgsRasterLayer) and _l.name() == _name:
        rl = _l
        break
if rl is None:
    _other = [x for x in prj.mapLayers().values() if x.name() == _name]
    if _other:
        raise ValueError('%s is a %s layer - raster_style needs a raster; use classify/style for vectors'
                         % (_name, _layer_kind(_other[0])))
    raise ValueError('raster not found: ' + str(_name) + ' (list first)')
mode = str(P.get('mode') or 'pseudocolor').strip().lower()
if mode not in ('pseudocolor', 'gray', 'rgb'):
    raise ValueError('raster_style mode must be pseudocolor, gray or rgb; got ' + str(P.get('mode')))
prov = rl.dataProvider()
if prov is None:
    raise RuntimeError('raster has no data provider')
_nb = int(rl.bandCount())
bands = [int(b) for b in (P.get('bands') or ([1, 2, 3] if mode == 'rgb' else []))]
if mode == 'rgb':
    if len(bands) != 3:
        raise ValueError('rgb needs three band numbers; got ' + str(P.get('bands')))
    for _b in bands:
        if _b < 1 or _b > _nb:
            raise ValueError('band out of range: this raster has %d band(s); got %s' % (_nb, bands))
band = int(P.get('band') or 1)
if band < 1 or band > _nb:
    raise ValueError('band out of range: this raster has %d band(s); got %d' % (_nb, band))
info = {'layer': rl.name(), 'mode': mode}
if mode == 'rgb':
    renderer = QgsMultiBandColorRenderer(prov, bands[0], bands[1], bands[2])
    info['bands'] = bands
elif mode == 'gray':
    renderer = QgsSingleBandGrayRenderer(prov, band)
    ce = QgsContrastEnhancement(prov.dataType(band))
    ce.setContrastEnhancementAlgorithm(QgsContrastEnhancement.StretchToMinimumMaximum)
    renderer.setContrastEnhancement(ce)
    info['band'] = band
else:
    stats = _band_stats(prov, band, QgsRasterBandStats.Min | QgsRasterBandStats.Max)
    lo, hi = float(stats.minimumValue), float(stats.maximumValue)
    if not hi > lo:
        raise ValueError('band %d has no value range (min %s, max %s) - pick another band'
                         % (band, lo, hi))
    classes = max(2, min(int(P.get('classes') or 5), 32))
    colors = P.get('colors') or ['#2c7bb6', '#abd9e9', '#ffffbf', '#fdae61', '#d7191c']
    items = []
    for i in range(classes):
        f = float(i) / float(classes - 1)
        items.append(QgsColorRampShader.ColorRampItem(lo + (hi - lo) * f,
                                                      QColor(colors[i % len(colors)]),
                                                      ('%.6g' % (lo + (hi - lo) * f))))
    ramp = QgsColorRampShader()
    ramp.setColorRampType(QgsColorRampShader.Interpolated)
    ramp.setColorRampItemList(items)
    shader = QgsRasterShader()
    shader.setRasterShaderFunction(ramp)
    renderer = QgsSingleBandPseudoColorRenderer(prov, band, shader)
    renderer.setClassificationMin(lo)
    renderer.setClassificationMax(hi)
    info.update({'band': band, 'classes': classes, 'min': round(lo, 6), 'max': round(hi, 6),
                 'colors': colors})
rl.setRenderer(renderer)
rl.triggerRepaint()
info['renderer'] = rl.renderer().type()
result = info`

};

const FEATURE_BODY = {
  query: `
l = L(P['layer'])
expr = P.get('expression') or ''
req = QgsFeatureRequest()
if expr:
    req.setFilterExpression(expr)
_nlim = max(1, int(P.get('limit') or 20))
# One extra row tells us whether the layer holds more, without a second full scan.
req.setLimit(_nlim + 1)
fields = P.get('fields') or [f.name() for f in l.fields()]
rows = []
for f in l.getFeatures(req):
    d = {k: f[k] for k in fields}
    if P.get('include_geometry'):
        d['__wkt__'] = f.geometry().asWkt()
    rows.append(d)
_trunc = len(rows) > _nlim
if _trunc:
    rows = rows[:_nlim]
result = {'layer': l.name(), 'count': len(rows), 'limit': _nlim, 'truncated': _trunc,
          'total': int(l.featureCount()) if not expr else None, 'rows': rows}`,
  select: `
l = L(P['layer'])
if not isinstance(l, QgsVectorLayer):
    raise ValueError('select needs a vector layer; ' + l.name() + ' is raster')
mode = (P.get('mode') or 'replace').lower()
if mode not in ('replace', 'new', 'add', 'remove'):
    raise ValueError('mode must be replace, new, add or remove; got ' + mode)
expr = P.get('expression') or ''
fids = [f.id() for f in l.getFeatures(QgsFeatureRequest().setFilterExpression(expr) if expr else QgsFeatureRequest())]
if mode in ('replace', 'new'):
    # 'new' is the QGIS name for replacing the selection, not for subtracting the hits.
    l.selectByIds(fids)
elif mode == 'add':
    cur = set(l.selectedFeatureIds()); l.selectByIds(list(cur | set(fids)))
else:
    cur = set(l.selectedFeatureIds()); l.selectByIds(list(cur - set(fids)))
result = {'layer': l.name(), 'mode': mode, 'count': len(fids), 'selected_total': len(l.selectedFeatureIds())}`,
  select_by_location: `
l = L(P['layer']); src = L(P['source_layer'])
for _l2, _what in ((l, 'layer'), (src, 'source_layer')):
    if not isinstance(_l2, QgsVectorLayer):
        raise ValueError('select_by_location needs vector layers; ' + _what + ' is a raster'
                         ' - raster/vector work belongs to qgis_analysis (zonal_stats, clip)')
pred = (P.get('predicate') or 'intersects').lower()
dist = float(P.get('distance') or 0)
_xf = None
if src.crs() != l.crs():
    # Comparing a layer in one CRS with a source in another compares numbers, not places.
    _xf = QgsCoordinateTransform(src.crs(), l.crs(), prj)
geoms = []
for f in src.getFeatures():
    g = f.geometry()
    if dist > 0:
        g = g.buffer(dist, 8)
    if not g.isEmpty():
        if _xf is not None:
            g.transform(_xf)
        geoms.append(g)
mode = (P.get('mode') or 'replace').lower()
if mode not in ('replace', 'new', 'add', 'remove'):
    raise ValueError('mode must be replace, new, add or remove; got ' + mode)
hit = []
for f in l.getFeatures():
    g = f.geometry()
    if g.isEmpty():
        continue
    ok = False
    for sg in geoms:
        if pred == 'intersects':
            ok = g.intersects(sg)
        elif pred == 'within':
            ok = g.within(sg)
        elif pred == 'contains':
            ok = g.contains(sg)
        elif pred == 'touches':
            ok = g.touches(sg)
        elif pred == 'overlaps':
            ok = g.overlaps(sg)
        elif pred == 'crosses':
            ok = g.crosses(sg)
        else:
            ok = g.disjoint(sg)
        if ok:
            break
    if ok:
        hit.append(f.id())
if mode in ('replace', 'new'):
    l.selectByIds(hit)
elif mode == 'add':
    l.selectByIds(list(set(l.selectedFeatureIds()) | set(hit)))
else:
    l.selectByIds(list(set(l.selectedFeatureIds()) - set(hit)))
result = {'layer': l.name(), 'predicate': pred, 'count': len(hit), 'mode': mode,
          'selected_total': len(l.selectedFeatureIds())}`,
  selected: `
l = L(P['layer'])
ids = l.selectedFeatureIds()[: int(P.get('limit') or 20)]
rows = []
for f in l.getFeatures(QgsFeatureRequest().setFilterFids(ids)):
    rows.append({'fid': f.id(), **{k: f[k] for k in [fl.name() for fl in l.fields()]}})
result = {'layer': l.name(), 'count': len(rows), 'rows': rows}`,
  add: `
l = L(P['layer'])
if not isinstance(l, QgsVectorLayer):
    raise ValueError('only vector layers are supported')
f = QgsFeature(l.fields())
values = P.get('values') or {}
_have = [fl.name() for fl in l.fields()]
_missing = [k for k in values if k not in _have]
if _missing:
    raise ValueError(
        'the layer has no field(s) %s (it has: %s). Add them first with '
        'qgis_feature action=field_add {field: "%s", field_type: "string"}, '
        'or drop them from values.' % (
            ', '.join(repr(m) for m in _missing),
            ', '.join(_have) or 'none', _missing[0]))
for k, v in values.items():
    f[k] = v
if P.get('geometry_wkt'):
    _g = QgsGeometry.fromWkt(P['geometry_wkt'])
    if _g.isNull() or _g.isEmpty():
        raise ValueError('geometry_wkt does not parse: %s - write it as WKT, e.g. '
                         '"POINT (116.4 39.9)" or "POLYGON ((...))", or drop it' % P['geometry_wkt'])
    f.setGeometry(_g)
l.startEditing()
ok = l.addFeature(f)
if not ok:
    l.rollBack()
    raise ValueError('the layer refused the feature (addFeature returned false) - nothing was added')
if not l.commitChanges():
    _errs = '; '.join(str(e) for e in l.commitErrors()) or 'the provider refused the change'
    l.rollBack()
    raise ValueError('the feature could not be committed: %s - nothing was added' % _errs)
result = {'layer': l.name(), 'added': True, 'feature_count': l.featureCount()}`,
  update: `
l = L(P['layer'])
if not P.get('confirm'):
    raise ValueError('confirm=true required for update')
expr = P.get('expression') or ''
values = P.get('values') or {}
limit = int(P.get('limit') or 1000)
req = QgsFeatureRequest().setLimit(limit)
if expr:
    req.setFilterExpression(expr)
idx = {k: l.fields().indexOf(k) for k in values}
_missing = [k for k, i in idx.items() if i < 0]
if _missing:
    raise ValueError(
        'the layer has no field(s) %s (it has: %s) - nothing was changed.' % (
            ', '.join(repr(m) for m in _missing),
            ', '.join(fl.name() for fl in l.fields()) or 'none'))
l.startEditing()
n, bad = 0, 0
for f in l.getFeatures(req):
    for k, i in idx.items():
        if not l.changeAttributeValue(f.id(), i, values[k]):
            bad += 1
    n += 1
if not l.commitChanges():
    _errs = '; '.join(str(e) for e in l.commitErrors()) or 'the provider refused the change'
    l.rollBack()
    raise ValueError('the changes could not be committed: %s - nothing was changed' % _errs)
result = {'layer': l.name(), 'updated': n, 'limit': limit,
          'truncated': bool(n >= limit and not expr)}
if bad:
    result['rejected'] = bad
    result['note'] = 'the provider refused %d value(s); check the field types' % bad`,
  delete: `
l = L(P['layer'])
if not P.get('confirm'):
    raise ValueError('confirm=true required for delete')
expr = P.get('expression') or ''
limit = int(P.get('limit') or 1000)
req = QgsFeatureRequest().setLimit(limit)
if expr:
    req.setFilterExpression(expr)
fids = [f.id() for f in l.getFeatures(req)]
l.startEditing()
for fid in fids:
    l.deleteFeature(fid)
if not l.commitChanges():
    _errs = '; '.join(str(e) for e in l.commitErrors()) or 'the provider refused the change'
    l.rollBack()
    raise ValueError('the deletions could not be committed: %s - nothing was deleted' % _errs)
result = {'layer': l.name(), 'deleted': len(fids), 'limit': limit,
          'truncated': bool(len(fids) >= limit and not expr),
          'feature_count': l.featureCount()}`,
  field_add: `
l = L(P['layer'])
if l.fields().indexOf(P['field']) >= 0:
    raise ValueError('field already exists: %s (fields: %s) - pick another name, or use '
                     'action=field_calc to fill it'
                     % (P['field'], _names(list(l.fields())) or 'none'))
from qgis.PyQt.QtCore import QVariant as _QV
tnames = {'string': 'String', 'integer': 'Int', 'double': 'Double', 'date': 'Date', 'datetime': 'DateTime'}
tname = (P.get('field_type') or 'double')
ftype = getattr(_QV, tnames.get(tname, 'Double'), _QV.Double)
l.startEditing()
if not l.dataProvider().addAttributes([QgsField(P['field'], ftype, tname)]):
    l.rollBack()
    raise ValueError('the provider refused the new field %s - nothing was added' % P['field'])
l.updateFields()
if not l.commitChanges():
    _errs = '; '.join(str(e) for e in l.commitErrors()) or 'the provider refused the change'
    l.rollBack()
    raise ValueError('the new field could not be committed: %s - nothing was added' % _errs)
if l.fields().indexOf(P['field']) < 0:
    raise ValueError('the field %s is still missing after the edit - the provider ignored it' % P['field'])
result = {'layer': l.name(), 'field': P['field'], 'added': True}`,
  field_calc: `
l = L(P['layer'])
if not P.get('expression'):
    raise ValueError('expression required')
idx = l.fields().indexOf(P['field'])
if idx < 0:
    raise ValueError('field not found: ' + P['field'])
from qgis.core import QgsExpression, QgsExpressionContext, QgsExpressionContextUtils
# An expression that does not parse evaluates to NULL, so writing it straight into the field
# empties the whole column and still reports success. Refuse it before touching a feature.
expr = QgsExpression(P['expression'])
if not expr.isValid():
    raise ValueError('expression %s does not parse: %s (write it the way the field calculator '
                     'does, e.g. "length(name) * 2")'
                     % (P['expression'], expr.parserErrorString().strip()))
ctx = QgsExpressionContext()
ctx.appendScopes(QgsExpressionContextUtils.globalProjectLayerScopes(l))
expr.prepare(ctx)
l.startEditing()
n, nulls = 0, 0
for f in l.getFeatures():
    ctx.setFeature(f)
    val = expr.evaluate(ctx)
    if expr.hasEvalError():
        l.rollBack()
        raise ValueError('expression %s failed on feature %s: %s'
                         % (P['expression'], f.id(), expr.evalErrorString()))
    if val is None:
        nulls += 1
    l.changeAttributeValue(f.id(), idx, val)
    n += 1
if not l.commitChanges():
    _errs = '; '.join(str(e) for e in l.commitErrors()) or 'the provider refused the change'
    l.rollBack()
    raise ValueError('the calculated values could not be committed: %s - nothing was changed' % _errs)
result = {'layer': l.name(), 'field': P['field'], 'updated': n}
if nulls:
    result['nulls'] = nulls`,
  field_delete: `
l = L(P['layer'])
idx = l.fields().indexOf(P['field'])
if idx < 0:
    raise ValueError('field not found: ' + P['field'])
l.startEditing()
if not l.dataProvider().deleteAttributes([idx]):
    l.rollBack()
    raise ValueError('the provider refused to delete %s - nothing was changed' % P['field'])
l.updateFields()
if not l.commitChanges():
    _errs = '; '.join(str(e) for e in l.commitErrors()) or 'the provider refused the change'
    l.rollBack()
    raise ValueError('the field could not be deleted: %s - nothing was changed' % _errs)
result = {'layer': l.name(), 'field': P['field'], 'removed': True}`,
  field_rename: `
l = L(P['layer'])
if not P.get('new_name'):
    raise ValueError('new_name required')
idx = l.fields().indexOf(P['field'])
if idx < 0:
    raise ValueError('field not found: ' + P['field'])
l.startEditing()
if not l.renameAttribute(idx, P['new_name']):
    l.rollBack()
    raise ValueError('the provider refused to rename %s to %s - nothing was changed'
                     % (P['field'], P['new_name']))
if not l.commitChanges():
    _errs = '; '.join(str(e) for e in l.commitErrors()) or 'the provider refused the change'
    l.rollBack()
    raise ValueError('the rename could not be committed: %s - nothing was changed' % _errs)
result = {'layer': l.name(), 'from': P['field'], 'to': P['new_name']}`,
  table: `
lyr = L(P['layer'])
fields = P.get('fields') or [f.name() for f in lyr.fields()]
sort_by = P.get('sort_by')
order = (P.get('order') or 'asc').lower()
limit = int(P.get('limit') or 200)
offset = int(P.get('offset') or 0)
req = QgsFeatureRequest()
rows = []
for f in lyr.getFeatures(req):
    rows.append([f[n] for n in fields])
if sort_by:
    if sort_by not in fields:
        raise ValueError('sort_by not in fields: ' + str(sort_by))
    idx = fields.index(sort_by)
    rows.sort(key=lambda r: (r[idx] is None, r[idx]), reverse=(order == 'desc'))
total = len(rows)
page = rows[offset:offset + limit]
result = {'layer': lyr.name(), 'fields': fields, 'total': total, 'offset': offset,
          'returned': len(page), 'rows': page, 'truncated': offset + limit < total}`,

};

const LAYOUT_BODY = {
  list: `
_all = [l.name() for l in prj.layoutManager().layouts()]
_nlim = _lim()
result = {'count': min(len(_all), _nlim), 'total': len(_all), 'truncated': len(_all) > _nlim, 'layouts': _all[:_nlim]}`,
  create: `
name = P['layout_name']
lm = prj.layoutManager()
if lm.layoutByName(name) is not None:
    raise ValueError('layout already exists: ' + name)
lay = QgsPrintLayout(prj); lay.setName(name); lay.initializeDefaults()
_pw, _ph = P.get('page_width'), P.get('page_height')
if (_pw is None) != (_ph is None):
    raise ValueError('page_width and page_height go together; got %r and %r' % (_pw, _ph))
if _pw is not None and _ph is not None:
    if float(_pw) <= 0 or float(_ph) <= 0:
        raise ValueError('page size must be positive; got %sx%s mm' % (_pw, _ph))
    pg = lay.pageCollection().pages()[0]
    pg.setPageSize(QgsLayoutSize(float(_pw), float(_ph), MM()))
lm.addLayout(lay)
_bg = P.get('background')
if _bg:
    _pg = lay.pageCollection().pages()[0]
    _s = QgsLayoutItemShape(lay); _s.setShapeType(QgsLayoutItemShape.Rectangle)
    _s.setSymbol(QgsFillSymbol.createSimple({'color': _bg, 'outline_color': _bg, 'outline_width': '0'}))
    lay.addLayoutItem(_s); _s.setZValue(-1000)
    _s.attemptMove(QgsLayoutPoint(0, 0, MM()))
    _s.attemptResize(QgsLayoutSize(_pg.pageSize().width(), _pg.pageSize().height(), MM()))
result = {'name': lay.name(), 'layouts': [l.name() for l in lm.layouts()]}`,
  info: `
lay = LAYOUT(P['layout'])
pg = lay.pageCollection().pages()[0]
items = []
for it in lay.items():
    if not isinstance(it, QgsLayoutItem):
        continue
    if _is_page(it):
        continue
    d = {'index': len(items), 'uuid': _item_uuid(it), 'kind': type(it).__name__, 'rect': rect_of(it)}
    if isinstance(it, QgsLayoutItemMap):
        d['layers'] = [l.name() for l in it.layers()]
        # The extent is what decides whether the frame shows anything: an item with no
        # extent renders a blank box and the scale bar invents a planetary scale.
        d['extent'] = _ext_of(it)
        d['crs'] = it.crs().authid()
    if isinstance(it, QgsLayoutItemLabel):
        d['text'] = it.text()[:60]
    items.append(d)
result = {'layout': lay.name(),
          'page': [round(pg.pageSize().width(), 1), round(pg.pageSize().height(), 1)],
          'items': items}`,
  add_item: `
lay = LAYOUT(P['layout'])
_extra = {}
kind = P['kind']
x = float(P.get('x') or 0); y = float(P.get('y') or 0)
w = P.get('width'); h = P.get('height')
z = P.get('z')
layers = [L(n) for n in (P.get('layers') or [])]
item = None
# A table creates one label per cell; every other kind creates a single item. Without
# this default the trailing check for created items raised NameError for
# map/legend/scalebar/text - i.e. every add_item that was not a table.
made = []
if kind == 'map':
    if w is None:
        # 160 mm is the A4 landscape default that leaves room for a legend; refusing
        # the call taught a model nothing and cost a round trip.
        w = 160.0
    m = QgsLayoutItemMap(lay)
    lay.addLayoutItem(m)
    m.attemptMove(QgsLayoutPoint(x, y, MM()))
    fit = P.get('fit_layer')
    target = L(fit) if fit else (layers[0] if layers else None)
    if target is not None:
        e = target.extent()
        # A point has a zero-area extent and a flat line has one zero axis: pad each axis
        # on its own, or the aspect below divides by zero (and the frame renders blank).
        _pad = 0.01 if target.crs().isGeographic() else 100.0
        if e.width() <= 0:
            e.setXMinimum(e.xMinimum() - _pad); e.setXMaximum(e.xMaximum() + _pad)
        if e.height() <= 0:
            e.setYMinimum(e.yMinimum() - _pad); e.setYMaximum(e.yMaximum() + _pad)
        if h is None:
            h = float(w) * e.height() / e.width()
        _page = lay.pageCollection().pages()[0].pageSize()
        _maxh = _page.height() - y - 5
        if _maxh > 5 and float(h) > _maxh:
            w = float(w) * _maxh / float(h)
            h = _maxh
        m.attemptResize(QgsLayoutSize(float(w), float(h), MM()))
        m.setCrs(target.crs())
    else:
        if h is None:
            h = float(w) * 0.6
        m.attemptResize(QgsLayoutSize(float(w), float(h), MM()))
    m.setBackgroundEnabled(True)
    m.setBackgroundColor(QColor(P.get('background') or '#ffffff'))
    if not layers:
        # fit_layer names the subject of the map: drawing every layer of the project on top of
        # it buries the subject and makes the legend list unrelated layers.
        layers = [target] if target is not None else [l for l in prj.mapLayers().values() if l.isValid()]
    if layers:
        m.setLayers(layers)
        m.setKeepLayerSet(True)
    if target is not None:
        m.zoomToExtent(e)
    _rect = _extent_arg(P)
    if _rect is not None:
        # An explicit extent wins over the layer framing: it is the only way to frame a
        # subject that is not a whole layer (a corner of a raster, a padded view).
        if P.get('crs'):
            _crs = P['crs']
        elif prj.crs().isValid():
            _crs = prj.crs().authid()
        else:
            _crs = target.crs().authid() if target is not None else 'EPSG:4326'
        _r = QgsCoordinateReferenceSystem(_crs)
        if _r.isValid() and prj.crs().isValid() and _r != prj.crs():
            _rect = QgsCoordinateTransform(_r, prj.crs(), prj).transformBoundingBox(_rect)
        m.setCrs(prj.crs() if prj.crs().isValid() else _r)
        m.zoomToExtent(_rect)
    m.invalidateCache()
    item = m
elif kind == 'legend':
    if w is None:
        # 60 mm fits beside a map on A4; refusing the call taught nothing.
        w = 60.0
    lg = QgsLayoutItemLegend(lay)
    base = first_map(lay)
    if base is not None:
        lg.setLinkedMap(base)
    _legend_title = P.get('title') or '图例'
    lay.addLayoutItem(lg)
    lg.attemptMove(QgsLayoutPoint(x, y, MM()))
    # Never edit this root: it mirrors the project's layer tree, so removing nodes from it
    # removes the layers from the project. Let the link to the map do the filtering instead.
    if base is not None:
        lg.setLegendFilterByMapEnabled(True)
    root = lg.model().rootGroup()
    fam = P.get('family') or 'Microsoft YaHei'
    _legend_text(lg, QgsLegendStyle.Style.Title, QFont(fam, 10))
    _legend_text(lg, QgsLegendStyle.Style.Subgroup, QFont(fam, 8))
    _legend_text(lg, QgsLegendStyle.Style.SymbolLabel, QFont(fam, 8))
    lg.updateLegend()
    lg.setTitle(_legend_title)
    if h is None:
        rows = 0
        for ch in root.children():
            rows += 1
            try:
                lyr = ch.layer()
            except Exception:
                lyr = None
            if lyr is None:
                continue
            rd = lyr.renderer()
            for attr in ('categories', 'ranges'):
                try:
                    items = getattr(rd, attr)()
                    if items:
                        rows += len(items)
                except Exception:
                    pass
            try:
                if hasattr(rd, 'rootRule'):
                    rows += len(rd.rootRule().children())
            except Exception:
                pass
        h = 9 + 5.2 * max(rows, 2)
    lg.attemptResize(QgsLayoutSize(float(w), float(h), MM()))
    item = lg
elif kind == 'scalebar':
    if w is not None or h is not None:
        raise ValueError('kind=scalebar sizes itself from the linked map map_scale and '
                         'segments/units_per_segment; width/height are not applied, so drop them')
    sb = QgsLayoutItemScaleBar(lay)
    base = first_map(lay)
    if base is not None:
        sb.setLinkedMap(base)
    sb.setStyle('Single Box')
    sb.setUnits(QgsUnitTypes.DistanceKilometers if (P.get('unit') or 'km') == 'km' else QgsUnitTypes.DistanceMeters)
    sb.setUnitLabel(P.get('unit') or 'km')
    sb.setNumberOfSegments(int(P.get('segments') or 2))
    sb.setUnitsPerSegment(float(P.get('units_per_segment') or 50))
    _scalebar_text(sb, QFont(P.get('family') or 'Microsoft YaHei', 8))
    lay.addLayoutItem(sb)
    sb.attemptMove(QgsLayoutPoint(x, y, MM()))
    # A scale bar's width follows the map scale, so a coarse units_per_segment can push it
    # far past the page edge (a 50 km segment over a small extent is metres wide on paper).
    # Shrink it until it fits the page instead of exporting a bar that runs off the sheet.
    _page = lay.pageCollection().pages()[0].pageSize()
    _maxw = float(_page.width()) - x - 5
    for _ in range(12):
        _w = sb.rect().width()
        if _w <= _maxw or _w <= 1:
            break
        _up = sb.unitsPerSegment() * (_maxw / _w)
        if _up <= 0:
            break
        sb.setUnitsPerSegment(max(_up, 0.001))
    # Then snap to a readable 1/2/5 step: a bar labelled "4.378215" is useless on a map.
    _up = sb.unitsPerSegment()
    if _up > 0:
        import math as _m
        _e = _m.floor(_m.log10(_up))
        for _mul in (5.0, 2.0, 1.0):
            _cand = _mul * (10.0 ** _e)
            if _cand <= _up:
                sb.setUnitsPerSegment(_cand)
                break
        else:
            sb.setUnitsPerSegment(10.0 ** _e)
    try:
        sb.setDecimalPlaces(0)
    except Exception:
        pass
    item = sb
elif kind == 'north_arrow':
    na = QgsLayoutItemPicture(lay)
    na.setPicturePath(':/images/north_arrows/layout_default_north_arrow.svg')
    sz = float(P.get('size') or 10)
    lay.addLayoutItem(na)
    na.attemptMove(QgsLayoutPoint(x, y, MM()))
    na.attemptResize(QgsLayoutSize(sz, sz, MM()))
    item = na
elif kind == 'text':
    if not P.get('text'):
        raise ValueError('kind=text requires text')
    t = QgsLayoutItemLabel(lay)
    t.setText(P['text'])
    f = QFont(P.get('family') or 'Microsoft YaHei')
    f.setPointSizeF(float(P.get('size') or 10))
    f.setBold(bool(P.get('bold')))
    _label_text(t, f, P.get('color') or '#2E2A24')
    lay.addLayoutItem(t)
    al = str(P.get('align') or 'left').lower()
    if w is not None:
        t.attemptMove(QgsLayoutPoint(x, y, MM()))
        t.attemptResize(QgsLayoutSize(float(w), float(h or 6), MM()))
        t.setHAlign(Qt.AlignmentFlag.AlignRight if al.startswith('r') else (Qt.AlignmentFlag.AlignHCenter if al.startswith('c') else Qt.AlignmentFlag.AlignLeft))
    else:
        t.adjustSizeToText()
        t.attemptMove(QgsLayoutPoint(x, y, MM()))
    item = t
elif kind == 'rect':
    if w is None or h is None:
        raise ValueError('kind=rect requires width and height in mm (e.g. 160 and 100)')
    s = QgsLayoutItemShape(lay)
    s.setShapeType(QgsLayoutItemShape.Rectangle)
    s.setSymbol(QgsFillSymbol.createSimple({'color': P.get('color') or '#ffffff',
                                            'outline_color': P.get('outline_color') or 'transparent',
                                            'outline_width': str(P.get('outline_width') or 0)}))
    lay.addLayoutItem(s)
    s.attemptMove(QgsLayoutPoint(x, y, MM()))
    s.attemptResize(QgsLayoutSize(float(w), float(h), MM()))
    item = s
elif kind == 'swatch':
    shape = str(P.get('shape') or 'circle').lower()
    col = QColor(P.get('color') or '#B04A32')
    sz = float(P.get('size') or 3)
    if shape == 'line':
        s = QgsLayoutItemShape(lay)
        s.setShapeType(QgsLayoutItemShape.Rectangle)
        s.setSymbol(QgsFillSymbol.createSimple({'color': col.name(), 'outline_color': col.name(), 'outline_width': '0'}))
        lay.addLayoutItem(s)
        s.attemptMove(QgsLayoutPoint(x, y, MM()))
        s.attemptResize(QgsLayoutSize(float(P.get('length') or 12), float(P.get('line_width') or 0.5), MM()))
    else:
        s = QgsLayoutItemShape(lay)
        s.setShapeType(QgsLayoutItemShape.Ellipse if shape == 'circle' else QgsLayoutItemShape.Rectangle)
        s.setSymbol(QgsFillSymbol.createSimple({'color': col.name(),
                                                'outline_color': P.get('outline_color') or col.name(),
                                                'outline_width': str(P.get('outline_width') or 0.15)}))
        lay.addLayoutItem(s)
        s.attemptMove(QgsLayoutPoint(x, y, MM()))
        s.attemptResize(QgsLayoutSize(sz, sz, MM()))
        if P.get('length') is not None or P.get('line_width') is not None:
            _extra['warning'] = ('length/line_width only apply to shape=line; a %s swatch is '
                                 'size x size (size=%g mm)' % (shape, sz))
    item = s
elif kind == 'graticule':
    maps = [it for it in lay.items() if it.type() == 65639]
    if not maps:
        raise ValueError('graticule requires a map item first')
    m = maps[int(P.get('map') or 0)]
    step = float(P.get('step') or 1)
    col = QColor(P.get('color') or '#A99C83')
    lw = float(P.get('width') or 0.15)
    # Use the map item's own grid: native, stable, and it draws the annotations.
    g = m.grid()
    g.setEnabled(True)
    g.setCrs(QgsCoordinateReferenceSystem('EPSG:4326'))
    g.setIntervalX(step)
    g.setIntervalY(step)
    g.setStyle(QgsLayoutItemMapGrid.Cross)
    g.setCrossLength(4.0)
    g.setFrameStyle(QgsLayoutItemMapGrid.NoFrame)
    try:
        g.setGridLineSymbol(QgsLineSymbol.createSimple({'color': col.name(), 'width': str(lw)}))
    except Exception:
        pass
    g.setAnnotationEnabled(bool(P.get('labels', True)))
    if P.get('labels', True):
        f = QFont(P.get('family') or 'Microsoft YaHei')
        f.setPointSizeF(float(P.get('label_size') or 7))
        _grid_text(g, f, col)
        try:
            g.setAnnotationFormat(QgsLayoutItemMapGrid.DegreeMinute)
        except Exception:
            g.setAnnotationFormat(QgsLayoutItemMapGrid.Degree)
        g.setAnnotationPrecision(0)
        try:
            g.setAnnotationDisplay(QgsLayoutItemMapGrid.ShowAll)
        except Exception:
            pass
    m.invalidateCache()
    lay.refresh()
    item = m
elif kind == 'table':
    rows = P.get('rows') or []
    made = []
    widths = [float(v) for v in (P.get('widths') or [])]
    rh = float(P.get('row_height') or 5.2)
    fs = float(P.get('size') or 7.4)
    fam = P.get('family') or 'Microsoft YaHei'
    col = QColor(P.get('color') or '#2E2A24')
    al = str(P.get('align') or 'left').lower()
    for ri, row in enumerate(rows):
        cx = x
        for ci, cell in enumerate(row):
            cw = widths[ci] if ci < len(widths) else 20.0
            t = QgsLayoutItemLabel(lay)
            t.setText(str(cell))
            f = QFont(fam)
            f.setPointSizeF(fs)
            f.setBold(bool(P.get('bold')) or (ri == 0 and bool(P.get('header'))))
            _label_text(t, f, col)
            lay.addLayoutItem(t)
            t.attemptMove(QgsLayoutPoint(cx, y + ri * rh, MM()))
            t.attemptResize(QgsLayoutSize(cw, rh, MM()))
            t.setHAlign(Qt.AlignmentFlag.AlignRight if al.startswith('r') else Qt.AlignmentFlag.AlignLeft)
            cx += cw
            made.append(t)
    item = None
else:
    raise ValueError('unknown kind: ' + str(kind))
if item is not None and z is not None:
    item.setZValue(float(z))
if item is not None:
    rect = rect_of(item)
else:
    rect = [x, y, float(w or sum([float(v) for v in (P.get('widths') or [])])), float(h or 0)]
_all = [it2 for it2 in lay.items() if isinstance(it2, QgsLayoutItem)]
if kind == 'table' and made:
    # A table is N labels, so there is no single uuid: hand back every one of them and
    # the box they cover, and stop claiming that nothing was created.
    rect = [x, y, float(sum(float(v) for v in (P.get('widths') or [20.0]))),
            float(len(rows) * float(P.get('row_height') or 5.2))]
result = {'layout': lay.name(), 'kind': kind,
          'uuid': item.uuid() if item is not None else None,
          'rect': rect,
          'note': ('use uuid with action=update_item; indexes shift as items are added'
                   if item is not None else
                   ('created %d labels (one per cell); action=info lists them with uuids' % len(made)
                    if made else 'no item was created'))}
if made:
    result['count'] = len(made)
    result['items'] = [it3.uuid() for it3 in made]
result.update(_extra)
if isinstance(item, QgsLayoutItemMap):
    # A frame with no extent is a blank box that looks like a broken export; hand the
    # extent back so the caller can see what it framed before spending an export.
    _e2 = item.extent()
    result['extent'] = _ext_of(item)
    if result['extent'] is None or _e2.width() <= 0 or _e2.height() <= 0:
        result['warning'] = ('map extent is empty - pass fit_layer or extent so the frame '
                             'has something to draw')
    elif not prj.crs().isValid():
        # Observed once: every element drew except the map. Without a project CRS the
        # renderer has nothing to transform into, and the page looks broken rather than
        # unfinished - say it here instead of leaving the model to guess.
        result['warning'] = ('the project has no CRS, so the map frame may render blank - '
                             'set one with qgis_project action=set_crs')`,
  update_item: `
lay = LAYOUT(P['layout'])
items = [it for it in lay.items() if isinstance(it, QgsLayoutItem)]
_uuid = P.get('uuid')
if _uuid:
    _hit = [n for n, x in enumerate(items) if x.uuid() == _uuid]
    if not _hit:
        raise IndexError('no item with uuid %s - call action=info for the current list' % _uuid)
    i = _hit[0]
else:
    if P.get('index') is None:
        raise ValueError('update_item needs index (from action=info) or uuid (from add_item)')
    i = int(P['index'])
if i < 0 or i >= len(items):
    raise IndexError('item index out of range: %d >= %d' % (i, len(items)))
it = items[i]
if P.get('remove'):
    lay.removeLayoutItem(it)
    result = {'removed': i, 'items': len([x for x in lay.items() if isinstance(x, QgsLayoutItem)])}
else:
    p = it.positionWithUnits(); s = it.sizeWithUnits()
    nx = p.x() if P.get('x') is None else float(P['x'])
    ny = p.y() if P.get('y') is None else float(P['y'])
    nw = s.width() if P.get('width') is None else float(P['width'])
    nh = s.height() if P.get('height') is None else float(P['height'])
    it.attemptMove(QgsLayoutPoint(nx, ny, MM()))
    it.attemptResize(QgsLayoutSize(nw, nh, MM()))
    _rect = _extent_arg(P) if isinstance(it, QgsLayoutItemMap) else None
    if _rect is not None:
        _in = QgsCoordinateReferenceSystem(P.get('crs') or prj.crs().authid())
        _map_crs = it.crs() if it.crs().isValid() else prj.crs()
        if _in.isValid() and _map_crs.isValid() and _in != _map_crs:
            _rect = QgsCoordinateTransform(_in, _map_crs, prj).transformBoundingBox(_rect)
        it.zoomToExtent(_rect)
        it.invalidateCache()
    lay.refresh()
    result = {'index': i, 'kind': type(it).__name__,
              'rect': [round(nx, 1), round(ny, 1), round(nw, 1), round(nh, 1)]}
    if isinstance(it, QgsLayoutItemMap):
        _e = it.extent()
        result['extent'] = [round(v, 4) for v in (_e.xMinimum(), _e.yMinimum(),
                                                  _e.xMaximum(), _e.yMaximum())]`,
  export: `
_layout_name = P.get('layout_name') or P.get('layout')
if not _layout_name:
    # One argument should be enough when the answer is obvious; with several layouts
    # a silent pick would export the wrong one, so the error names them instead.
    _lnames = [x.name() for x in prj.layoutManager().layouts()]
    if not _lnames:
        raise ValueError('no print layout in this project yet - create one with action=create layout_name=<name>')
    if len(_lnames) > 1:
        raise ValueError('this project has %d layouts (%s) - pass layout=<name> or layouts=[...]'
                         % (len(_lnames), ', '.join(_lnames)))
    _layout_name = _lnames[0]
P['layout_name'] = _layout_name
lay = LAYOUT(_layout_name)


def _export_one(_fmt, _tag=None):
    import tempfile
    want = _tagged(P['path'], _tag) if P.get('path') else None
    for _it in lay.items():
        try:
            if isinstance(_it, QgsLayoutItemMap):
                _it.invalidateCache()
        except Exception:
            pass
    lay.refresh()
    if _fmt == 'pdf':
        if want:
            path = want
        else:
            fd, path = tempfile.mkstemp(suffix='.pdf')
            os.close(fd)
            os.remove(path)
        st = QgsLayoutExporter.PdfExportSettings()
        r = _quiet_call(lambda: QgsLayoutExporter(lay).exportToPdf(path, st))
        if r != 0 or not os.path.exists(path):
            raise RuntimeError('layout pdf export failed (result %s)' % r)
        fd2, png = tempfile.mkstemp(suffix='.png'); os.close(fd2); os.remove(png)
        st2 = QgsLayoutExporter.ImageExportSettings()
        st2.dpi = int(P.get('dpi') or 300)
        r2 = _quiet_call(lambda: QgsLayoutExporter(lay).exportToImage(png, st2))
        return {'format': 'pdf', 'result': r, 'size_bytes': os.path.getsize(path),
                'file_path': path if want else _publish(path, 'pdf'),
                'image_path': _publish(png, 'png') if r2 == 0 and os.path.exists(png) else None,
                'hint': 'image_path is a PNG preview (read_image it); file_path is the deliverable PDF'}
    st = QgsLayoutExporter.ImageExportSettings()
    st.dpi = int(P.get('dpi') or 300)
    fd, path = tempfile.mkstemp(suffix='.png'); os.close(fd)
    os.remove(path)
    r = _quiet_call(lambda: QgsLayoutExporter(lay).exportToImage(path, st))
    if r != 0 or not os.path.exists(path):
        raise RuntimeError('layout export failed (result %s)' % r)
    out = {'format': 'png', 'result': r, 'size_bytes': os.path.getsize(path),
           'image_path': _publish(path, 'png'),
           'hint': 'read_image the image_path'}
    if want:
        _d = os.path.dirname(want)
        if _d and not os.path.isdir(_d):
            os.makedirs(_d, exist_ok=True)
        shutil.copyfile(path, want)
        out['file_path'] = want
        out['hint'] = 'file_path is the PNG that was asked for; image_path is the same image'
    return out


_fmts = [str(f).lower() for f in (P.get('formats') or []) if str(f).lower() in ('png', 'pdf')]
# A batch item already carries its one format; only the single call loops over formats.
_single = str(P.get('format') or '').lower()
if _single in ('png', 'pdf'):
    _fmts = [_single]
if len(_fmts) > 1:
    _out = []
    for _f in _fmts:
        _out.append(_export_one(_f, _f))
    result = {'count': len(_out), 'results': _out}
else:
    result = _export_one((_fmts or [P.get('format') or 'png'])[0])`,

  export_atlas: `
lay = LAYOUT(P['layout_name'])
atlas = lay.atlas()
if not atlas.enabled():
    raise ValueError('layout atlas is not enabled - turn it on in the layout designer first')
atlas.updateFeatures()
n = atlas.count()
if n <= 0:
    raise ValueError('layout atlas covers no features')
import glob
import tempfile
fmt = (P.get('format') or 'pdf').lower()
for _it in lay.items():
    try:
        if isinstance(_it, QgsLayoutItemMap):
            _it.invalidateCache()
    except Exception:
        pass
lay.refresh()
fd, path = tempfile.mkstemp(suffix='.pdf' if fmt == 'pdf' else '.png')
os.close(fd)
os.remove(path)
if fmt == 'pdf':
    st = QgsLayoutExporter.PdfExportSettings()
    r = _quiet_call(lambda: QgsLayoutExporter(lay).exportToPdf(atlas, path, st))
    if r != 0 or not os.path.exists(path):
        raise RuntimeError('atlas pdf export failed (result %s)' % r)
    fd2, png = tempfile.mkstemp(suffix='.png'); os.close(fd2); os.remove(png)
    st2 = QgsLayoutExporter.ImageExportSettings()
    st2.dpi = int(P.get('dpi') or 150)
    r2 = _quiet_call(lambda: QgsLayoutExporter(lay).exportToImage(atlas, png, st2))
    _pages = sorted(glob.glob(os.path.splitext(png)[0] + '*.png'))
    out = {'format': 'pdf', 'pages': n, 'result': r, 'size_bytes': os.path.getsize(path),
           'file_path': _publish(path, 'pdf'),
           'image_path': _publish(_pages[0], 'png') if _pages else None,
           'hint': 'file_path is the atlas PDF, one page per feature; image_path previews the first page'}
    _files = [path]
else:
    st = QgsLayoutExporter.ImageExportSettings()
    st.dpi = int(P.get('dpi') or 300)
    r = _quiet_call(lambda: QgsLayoutExporter(lay).exportToImage(atlas, path, st))
    _pages = sorted(glob.glob(os.path.splitext(path)[0] + '*.png'))
    if r != 0 or not _pages:
        raise RuntimeError('atlas png export failed (result %s)' % r)
    out = {'format': 'png', 'pages': n, 'files': len(_pages), 'result': r,
           'size_bytes': sum(os.path.getsize(f) for f in _pages),
           'image_path': _publish(_pages[0], 'png'),
           'hint': 'one file per feature; image_path is the first page'}
    _files = _pages
want = P.get('path')
if want:
    _stem, _ext = os.path.splitext(want)
    if _ext and len(_files) > 1:
        raise ValueError('an atlas writes one file per feature, so path must be a directory;'
                         ' got %s - pass something like ...\\atlas_out' % want)
    _dir = want if len(_files) > 1 else os.path.dirname(want) or '.'
    os.makedirs(_dir, exist_ok=True)
    _copied = []
    for _i, _f in enumerate(_files):
        _tgt = os.path.join(_dir, '%s_%s%s' % (_safe_name(lay.name()), _i + 1, os.path.splitext(_f)[1])) if len(_files) > 1 else want
        shutil.copyfile(_f, _tgt)
        _copied.append(_tgt)
    out['requested_path'] = want
    out['files'] = _copied
result = out`,
  legend_edit: `
lay = LAYOUT(P['layout'])
lgs = [it for it in lay.items() if isinstance(it, QgsLayoutItemLegend)]
if not lgs:
    raise ValueError('layout has no legend item')
_want_uuid = P.get('uuid')
if _want_uuid:
    _hit = [x for x in lgs if x.uuid() == _want_uuid]
    if not _hit:
        raise IndexError('no legend item with uuid %s - call action=info for the current list' % _want_uuid)
    lg = _hit[0]
elif P.get('index') is not None:
    _all3 = [it for it in lay.items() if isinstance(it, QgsLayoutItem)]
    _i3 = int(P['index'])
    if not (0 <= _i3 < len(_all3)) or not isinstance(_all3[_i3], QgsLayoutItemLegend):
        _where = [n for n, it in enumerate(_all3) if isinstance(it, QgsLayoutItemLegend)]
        raise IndexError('index %d is not a legend; the legends are at %s (or pass uuid)' % (_i3, _where))
    lg = _all3[_i3]
else:
    lg = lgs[0]
op = P.get('op') or 'style'
if op == 'style':
    f = QFont(P.get('family') or 'Microsoft YaHei')
    if P.get('size'):
        f.setPointSize(int(P['size']))
    _legend_text(lg, QgsLegendStyle.Style.Title, f)
    _legend_text(lg, QgsLegendStyle.Style.Subgroup, f)
    _legend_text(lg, QgsLegendStyle.Style.SymbolLabel, f)
elif op == 'columns':
    lg.setColumnCount(int(P.get('columns') or 1))
elif op == 'text':
    txt = P.get('text') or ''
    target = P.get('layer') or ((P.get('layers') or [None])[0])
    if not target:
        raise ValueError('op=text needs layer: the legend row to rename '
                         '(action=info lists the rows)')
    if not txt:
        raise ValueError('op=text needs text: the label to show in the legend row')
    # Manual sync first: while the model still follows the project its root is the
    # project tree, so setName() there would rename the QgsMapLayer itself.
    _legend_sync(lg, False)
    node = None
    for ch in lg.model().rootGroup().children():
        if ch.name() == target:
            node = ch
            break
    if node is None:
        _rows = [ch.name() for ch in lg.model().rootGroup().children()]
        raise ValueError('legend has no row named ' + str(target) + '; rows are ' + str(_rows))
    node.setName(txt)
elif op == 'remove':
    targets = P.get('layers') or []
    # Manual sync first: while the model follows the project its root is the project's
    # own tree, so a removal here would delete the layer instead of the legend row.
    _legend_sync(lg, False)
    root = lg.model().rootGroup()
    for ch in list(root.children()):
        if not targets or ch.name() in targets:
            root.removeChildNode(ch)
elif op == 'title':
    lg.setTitle(P.get('title') or '')
else:
    raise ValueError('unknown op: ' + str(op))
_legend_sync(lg, False)
lg.updateLegend()
lay.refresh()
result = {'layout': lay.name(), 'op': op,
          'items': [ch.name() for ch in lg.model().rootGroup().children()]}`,
  align: `
lay = LAYOUT(P['layout'])
mode = (P.get('align') or 'left').lower()
idxs = P.get('indexes') or []
items = [it for it in lay.items() if isinstance(it, QgsLayoutItem)]
if idxs:
    _bad = [i for i in idxs if not (0 <= i < len(items))]
    if _bad:
        raise IndexError('no item at index(es) %s - action=info lists %d items'
                         % (', '.join(str(i) for i in _bad), len(items)))
    sel = [items[i] for i in idxs]
else:
    sel = [it for it in items if not _is_page(it) and it.type() not in (65648, 65606)]
if not sel:
    raise ValueError('no items to align')
rects = [(it.positionWithUnits().x(), it.positionWithUnits().y(),
          it.sizeWithUnits().width(), it.sizeWithUnits().height()) for it in sel]
if mode == 'left':
    tgt = min(r[0] for r in rects)
    for it, r in zip(sel, rects):
        it.attemptMove(QgsLayoutPoint(tgt, r[1], MM()))
elif mode == 'right':
    tgt = max(r[0] + r[2] for r in rects)
    for it, r in zip(sel, rects):
        it.attemptMove(QgsLayoutPoint(tgt - r[2], r[1], MM()))
elif mode == 'top':
    tgt = min(r[1] for r in rects)
    for it, r in zip(sel, rects):
        it.attemptMove(QgsLayoutPoint(r[0], tgt, MM()))
elif mode == 'bottom':
    tgt = max(r[1] + r[3] for r in rects)
    for it, r in zip(sel, rects):
        it.attemptMove(QgsLayoutPoint(r[0], tgt - r[3], MM()))
elif mode == 'center_h':
    # centre horizontally: same x centre for every item
    c = sum(r[0] + r[2] / 2.0 for r in rects) / len(rects)
    for it, r in zip(sel, rects):
        it.attemptMove(QgsLayoutPoint(c - r[2] / 2.0, r[1], MM()))
elif mode == 'center_v':
    # centre vertically: same y centre for every item
    c = sum(r[1] + r[3] / 2.0 for r in rects) / len(rects)
    for it, r in zip(sel, rects):
        it.attemptMove(QgsLayoutPoint(r[0], c - r[3] / 2.0, MM()))
elif mode == 'distribute_h':
    sel.sort(key=lambda it: it.positionWithUnits().x())
    if len(sel) > 2:
        x0 = sel[0].positionWithUnits().x(); x1 = sel[-1].positionWithUnits().x()
        step = (x1 - x0) / (len(sel) - 1)
        for i, it in enumerate(sel):
            it.attemptMove(QgsLayoutPoint(x0 + step * i, it.positionWithUnits().y(), MM()))
elif mode == 'distribute_v':
    sel.sort(key=lambda it: it.positionWithUnits().y())
    if len(sel) > 2:
        y0 = sel[0].positionWithUnits().y(); y1 = sel[-1].positionWithUnits().y()
        step = (y1 - y0) / (len(sel) - 1)
        for i, it in enumerate(sel):
            it.attemptMove(QgsLayoutPoint(it.positionWithUnits().x(), y0 + step * i, MM()))
else:
    raise ValueError('unknown align mode: ' + str(mode))
lay.refresh()
result = {'layout': lay.name(), 'mode': mode, 'items': len(sel)}`,
};

const MAP_BODY = {
  render: `
# Clamp: a typo like width=200000 would try a 200k-pixel image and die in RAM.
w = max(64, min(int(P.get('width') or 800), 4096)); h = max(64, min(int(P.get('height') or 600), 4096))
import base64, tempfile
ms = QgsMapSettings()
_lay_name = P.get('layer')
_lay = L(_lay_name) if _lay_name else None
_root = prj.layerTreeRoot()
def _shown(_l):
    # A layer hidden in the tree is not on the canvas, so it must not be in the picture.
    _n = _root.findLayer(_l.id())
    return _n is None or bool(_n.isVisible())
if _lay is not None:
    _vis = [_lay]
else:
    _vis = [l for l in _root.layerOrder() if _shown(l)]
if not _vis:
    raise ValueError('nothing to render: every layer is hidden - turn one on with'
                     ' qgis_layer action=visibility visible=true, or name one with layer=<name>')
ms.setLayers(_vis)
ms.setDestinationCrs(prj.crs())
_e = _prj_extent()
if _lay is not None:
    # one named layer: frame it in the project CRS, not in the layer's own one
    _le = _lay.extent()
    if _le.width() > 0 or _le.height() > 0:
        if _lay.crs().isValid() and _lay.crs() != prj.crs():
            _le = QgsCoordinateTransform(_lay.crs(), prj.crs(), prj).transformBoundingBox(_le)
        _e = _le
if _e is None:
    raise RuntimeError('project has no layer extent to render: load a layer first, or pass extent=[xmin,ymin,xmax,ymax] (or xmin..ymax) to frame a fixed box - qgis_layer action=list shows what is loaded')
if None not in (P.get('xmin'), P.get('ymin'), P.get('xmax'), P.get('ymax')):
    _e = QgsRectangle(float(P['xmin']), float(P['ymin']), float(P['xmax']), float(P['ymax']))
    _crs = QgsCoordinateReferenceSystem(P['crs']) if P.get('crs') else prj.crs()
    if _crs.isValid() and _crs != prj.crs():
        _e = QgsCoordinateTransform(_crs, prj.crs(), prj).transformBoundingBox(_e)
    if _e.width() <= 0 or _e.height() <= 0:
        _pad = 0.01 if prj.crs().isGeographic() else 100.0
        _e = QgsRectangle(_e.xMinimum() - _pad, _e.yMinimum() - _pad,
                          _e.xMaximum() + _pad, _e.yMaximum() + _pad)
ms.setExtent(_e)
ms.setOutputSize(QSize(w, h))
ms.setBackgroundColor(QColor('white'))
img = QImage(QSize(w, h), QImage.Format.Format_ARGB32); img.fill(QColor('white'))
p = QPainter(img)
QgsMapRendererCustomPainterJob(ms, p).renderSynchronously()
p.end()
fd, path = tempfile.mkstemp(suffix='.png'); os.close(fd)
if not img.save(path, 'PNG') or not os.path.exists(path):
    raise RuntimeError('could not write the render to ' + path + ' (out of disk space?)')
result = {'width': w, 'height': h, 'size_bytes': os.path.getsize(path),
          'image_path': _publish(path, 'png'),
          'layers': [l.name() for l in _vis],
          'hint': 'read_image the image_path'}`,
  set_extent: `
_require_gui('set_extent')
canvas = list(iface.mapCanvases())[0] if iface is not None else None
if canvas is None:
    raise RuntimeError('no map canvas: needs a GUI session')
rect = QgsRectangle(float(P['xmin']), float(P['ymin']), float(P['xmax']), float(P['ymax']))
crs = QgsCoordinateReferenceSystem(P['crs']) if P.get('crs') else canvas.mapSettings().destinationCrs()
xf = QgsCoordinateTransform(crs, canvas.mapSettings().destinationCrs(), prj)
rect = xf.transformBoundingBox(rect)
canvas.setExtent(rect); canvas.refresh()
result = {'extent': [round(v, 1) for v in (rect.xMinimum(), rect.yMinimum(), rect.xMaximum(), rect.yMaximum())]}`,
  zoom_to_layer: `
_require_gui('zoom_to_layer')
canvas = list(iface.mapCanvases())[0] if iface is not None else None
if canvas is None:
    raise RuntimeError('no map canvas: needs a GUI session')
l = L(P['layer'])
xf = QgsCoordinateTransform(l.crs(), canvas.mapSettings().destinationCrs(), prj)
canvas.setExtent(xf.transformBoundingBox(l.extent())); canvas.refresh()
result = {'layer': l.name()}`,
};

const ANALYSIS_BODY = {
  list: `
kw = (P.get('keyword') or '').lower()
want = (P.get('provider') or '').lower()
limit = _lim()
reg = QgsApplication.processingRegistry()
if reg.algorithms() == [] or True:
    from qgis.analysis import QgsNativeAlgorithms
    try:
        reg.addProvider(QgsNativeAlgorithms())
    except Exception:
        pass
providers = {}
for a in reg.algorithms():
    pid = a.provider().id()
    providers[pid] = providers.get(pid, 0) + 1
if want and want not in providers:
    raise ValueError('unknown provider "' + want + '" - one of ' + ', '.join(sorted(providers)))
algs = []
total = 0
for a in reg.algorithms():
    if want and a.provider().id() != want:
        continue
    if kw and kw not in a.id().lower() and kw not in a.displayName().lower():
        continue
    total += 1
    if len(algs) < limit:
        algs.append({'id': a.id(), 'name': a.displayName()})
result = {'count': len(algs), 'total': total, 'truncated': total > len(algs),
          'providers': providers, 'algorithms': algs}`,
  help: `
reg = QgsApplication.processingRegistry()
alg = reg.algorithmById(P['algorithm'])
if alg is None:
    raise ValueError('algorithm not found: ' + P['algorithm'] + _alg_suggest(P['algorithm']))
params = []
for p in alg.parameterDefinitions():
    row = {'name': p.name(), 'type': p.type(), 'optional': bool(p.flags() & 8),
           'description': p.description()}
    # Enum parameters are useless without their options: GRASS/GDAL expect the
    # option name or index, and guessing it is what fails a first run.
    try:
        opts = list(p.options() or [])
        if opts:
            row['options'] = opts
    except Exception:
        pass
    try:
        if p.allowMultiple():
            row['multiple'] = True
    except Exception:
        pass
    try:
        d = p.defaultValue()
        if d is not None and d != '':
            row['default'] = d
            # An enum's default is an index; name the option so nobody counts.
            if row.get('options') and isinstance(d, int) and 0 <= d < len(row['options']):
                row['default_option'] = row['options'][d]
    except Exception:
        pass
    try:
        lo, hi = p.minimum(), p.maximum()
        if lo > -1e308:
            row['min'] = lo
        if hi < 1e308:
            row['max'] = hi
    except Exception:
        pass
    params.append(row)
result = {'id': alg.id(), 'name': alg.displayName(), 'parameters': params}`,
  run: `
from qgis import processing
alg = P['algorithm']
params = dict(P.get('params') or {})
reg = QgsApplication.processingRegistry()
ad = reg.algorithmById(alg)
if ad is None:
    from qgis.analysis import QgsNativeAlgorithms
    try:
        reg.addProvider(QgsNativeAlgorithms())
    except Exception:
        pass
    ad = reg.algorithmById(alg)
if ad is None:
    raise ValueError('algorithm not found: ' + alg + _alg_suggest(alg))
mapped = {}
for k, v in params.items():
    if isinstance(v, str) and prj.mapLayersByName(v):
        mapped[k] = prj.mapLayersByName(v)[0]
    else:
        mapped[k] = v
# Check the names against the algorithm's own definitions before QGIS does: an
# unknown name otherwise surfaces as a vague failure after the work started, and
# GDAL spells its parameters in caps while callers tend to type them lower.
_pdefs = {}
for pdef in ad.parameterDefinitions():
    try:
        _pdefs[pdef.name()] = pdef
    except Exception:
        pass
_lower = {}
for _n in _pdefs:
    _lower.setdefault(_n.lower(), []).append(_n)
_fixed = {}
_unknown = []
for _k, _v in mapped.items():
    if _k in _pdefs:
        _fixed[_k] = _v
        continue
    _cand = _lower.get(str(_k).lower()) or []
    if len(_cand) == 1:
        _fixed[_cand[0]] = _v
    else:
        _unknown.append(str(_k))
if _unknown:
    raise ValueError('unknown parameter(s) %s - this algorithm takes %s; action=help %s gives types, options and defaults'
                     % (', '.join(sorted(_unknown)), ', '.join(sorted(_pdefs)), alg))
mapped = _fixed
# A point parameter (gdal:viewshed OBSERVER, for one) is not a layer name: accept
# [x, y] or "x,y" as coordinates instead of letting QGIS reject the string.
for pdef in ad.parameterDefinitions():
    try:
        if pdef.type() != 'point':
            continue
    except Exception:
        continue
    v = mapped.get(pdef.name())
    if isinstance(v, (list, tuple)) and len(v) == 2:
        mapped[pdef.name()] = QgsPointXY(float(v[0]), float(v[1]))
    elif isinstance(v, str) and ',' in v and not prj.mapLayersByName(v):
        try:
            a, b = v.split(',', 1)
            mapped[pdef.name()] = QgsPointXY(float(a), float(b))
        except ValueError:
            pass
# Outputs: a sink the caller left empty stays in memory, and the result says so.
# Guessing a path would either overwrite a file or, worse, look like it wrote one.
_SINK_TYPES = ('sink', 'rasterDestination', 'vectorDestination',
               'fileDestination', 'folderDestination')
_sinks = []
_sink_kind = {}
for pdef in ad.parameterDefinitions():
    try:
        t = pdef.type()
    except Exception:
        continue
    if t in _SINK_TYPES:
        _sinks.append(pdef.name())
        _sink_kind[pdef.name()] = t
_wanted = P.get('output')
_named = [n for n in _sinks if mapped.get(n)]
if _wanted and len(_sinks) > 1 and not _named:
    raise ValueError('this algorithm has %d outputs (%s) so output= is ambiguous - name one in params, e.g. {"%s": "%s"}'
                     % (len(_sinks), ', '.join(_sinks), _sinks[0], _wanted))
_memory_outputs = []
_defaulted = {}
for n in _sinks:
    if mapped.get(n):
        continue
    if _wanted and len(_sinks) == 1:
        mapped[n] = _wanted
        continue
    if _sink_kind.get(n) == 'sink':
        # a vector sink is a real layer in memory, and it is added to the project
        mapped[n] = 'memory:'
        _memory_outputs.append(n)
        continue
    # raster/file sinks do not survive as 'memory:' - give them a file, otherwise
    # the run "succeeds" and the result cannot be reached afterwards
    ext = '.tif' if _sink_kind.get(n) == 'rasterDestination' else ''
    # name the file after the algorithm so the layer the result becomes is guessable
    _short = str(alg).split(':')[-1].replace('-', '_').replace('.', '_')[:24]
    _defaulted[n] = os.path.join(_OUT, '%s_%d_%s%s'
                                 % (_short, int(time.time() * 1000) % 100000, n.lower(), ext))
    mapped[n] = _defaulted[n]
# Required-but-absent and off-enum values are caught here for the same reason:
# QGIS would run until it trips over them, and the message would not name them.
_missing = []
for _n, _p in _pdefs.items():
    try:
        if bool(_p.flags() & 8):
            continue
        _d = _p.defaultValue()
    except Exception:
        continue
    if _d is not None and _d != '':
        continue
    if mapped.get(_n) in (None, ''):
        _missing.append(_n)
if _missing:
    raise ValueError('missing required parameter(s) %s - action=help %s lists them with types and defaults'
                     % (', '.join(sorted(_missing)), alg))
_bad = []
for _n, _p in _pdefs.items():
    _v = mapped.get(_n)
    if not isinstance(_v, str) or not _v:
        continue
    try:
        _opts = [str(o) for o in (_p.options() or [])]
    except Exception:
        _opts = []
    if _opts and _v not in _opts:
        _bad.append('%s=%s (one of %s)' % (_n, _v, ', '.join(_opts[:8])))
if _bad:
    raise ValueError('invalid option(s): %s; action=help %s lists every option' % ('; '.join(_bad), alg))
_overwrite = str(mapped.get('OVERWRITE', mapped.get('overwrite', ''))).strip().lower() in ('true', '1', 'yes')
_existing = []
for _n in _sinks:
    _p = mapped.get(_n)
    if (not isinstance(_p, str) or not _p or _p == 'memory:'
            or _p.startswith('memory:') or _sink_kind.get(_n) == 'folderDestination'):
        continue
    if not _overwrite and os.path.exists(_p):
        _existing.append('%s=%s' % (_n, _p))
if _existing:
    raise ValueError('output path already exists: %s - nothing was run; choose a new path or delete the old file first (or pass OVERWRITE=true if the algorithm supports it)' % '; '.join(_existing))
try:
    out = processing.run(alg, mapped)
except Exception as e:
    raise ValueError('%s (incomplete params: try action=help %s)' % (e, alg))
added = []
clean = {}
for k, v in (out or {}).items():
    if hasattr(v, 'source'):
        try:
            prj.addMapLayer(v)
            added.append(v.name())
            clean[k] = v.name()
        except Exception:
            clean[k] = 'layer'
    else:
        txt = v if isinstance(v, str) else str(v)
        clean[k] = txt if len(txt) <= 120 else (txt[:100] + '...')
_written = dict(_defaulted)
# A sink the caller named is just as reachable as one we defaulted — load either,
# otherwise an explicit output=file succeeds and the raster is nowhere in the project.
for _n in _sinks:
    _p = mapped.get(_n)
    if not _p or _p == 'memory:' or not os.path.exists(_p):
        continue
    if _n not in _written:
        _written[_n] = _p
    try:
        _l = QgsRasterLayer(_p, os.path.splitext(os.path.basename(_p))[0])
        if not _l.isValid():
            _l = QgsVectorLayer(_p, os.path.splitext(os.path.basename(_p))[0], 'ogr')
        if _l.isValid():
            prj.addMapLayer(_l)
            added.append(_l.name())
            clean[_n] = _p
    except Exception:
        pass
_unwritten = [k for k, v in (out or {}).items()
              if isinstance(v, str) and v and not v.startswith('memory:') and not os.path.exists(v)]
result = {'algorithm': alg, 'outputs': clean, 'added_layers': added}
if _written:
    result['written_outputs'] = _written
_hints = []
if _memory_outputs:
    result['memory_outputs'] = _memory_outputs
    _hints.append('no path was given for %s, so the result stayed in memory as a project layer'
                  ' (pass params={"%s": "<file>"} or output=<file> to write a file instead)'
                  % (', '.join(_memory_outputs), _memory_outputs[0]))
if _unwritten:
    result['unwritten_outputs'] = _unwritten
    _hints.append('returned success but wrote no file for ' + ', '.join(_unwritten)
                  + ' - pass the OUTPUT_* paths explicitly, or a memory: sink, and check action=help for '
                  + 'required options such as EXTENT_OPT/CREATION_OPTIONS')
    if str(alg).startswith('grass:'):
        _hints.append('GRASS algorithms can report success without output in this QGIS build - prefer the '
                      'native: or gdal: equivalent, or check the GRASS provider/frontend installation')
if _hints:
    result['hint'] = '; '.join(_hints)`,
  zonal_stats: `
rname = P.get('raster')
rl = None
for l in prj.mapLayers().values():
    if isinstance(l, QgsRasterLayer) and l.name() == rname:
        rl = l
        break
if rl is None:
    raise ValueError('raster not found: ' + str(rname))
if not P.get('layer'):
    raise ValueError('zonal_stats needs layer: the vector layer that receives the stats '
                     '(action=list shows them)')
vl = L(P['layer'])
from qgis.analysis import QgsZonalStatistics
prefix = P.get('prefix') or 'z_'
stats = Qgis.ZonalStatistic.All
band = int(P.get('band') or 1)
try:
    zs = QgsZonalStatistics(vl, rl, prefix, band, stats)
    res = None
except TypeError:
    zs = QgsZonalStatistics(vl, rl.dataProvider(), rl.crs(), rl.rasterUnitsPerPixelX(),
                            rl.rasterUnitsPerPixelY(), prefix, band, stats)
    res = None
res = zs.calculateStatistics(None)
if res != 0:
    raise RuntimeError('zonal statistics failed (result %s); the output fields would hold the'
                       ' previous run \'s numbers, so nothing was written' % res)
flds = [f.name() for f in vl.fields() if f.name().startswith(prefix)]
idx = [vl.fields().indexOf(n) for n in flds]
agg = {}
for f in vl.getFeatures():
    for n, i in zip(flds, idx):
        v = f[i]
        if v is None:
            continue
        agg.setdefault(n, []).append(float(v))
summary = {}
for n, vs in agg.items():
    summary[n] = {'count': len(vs), 'min': round(min(vs), 3), 'max': round(max(vs), 3),
                  'mean': round(sum(vs) / len(vs), 3)}
result = {'layer': vl.name(), 'raster': rl.name(), 'status': res, 'fields': flds, 'summary': summary}`,
  reclassify: `
from qgis import processing
rname = P.get('raster')
base = P.get('output') or (rname + '_reclass')
out_path = os.path.join(_OUT, base + '.tif')
_tbl = P.get('table') or []
if _tbl and isinstance(_tbl[0], (list, tuple)):
    _flat = []
    for _row in _tbl:
        if len(_row) != 3:
            raise ValueError('reclassify rows are [from, to, value]; got %s' % (list(_row),))
        _flat.extend(_row)
    _tbl = _flat
if len(_tbl) % 3:
    raise ValueError('reclassify needs triples [from, to, value]; %d numbers do not divide by 3'
                     % len(_tbl))
params = {'TABLE': _tbl, 'RANGE_BOUNDARIES': int(P.get('range_boundaries') or 0),
          'NODATA': P.get('nodata') if P.get('nodata') is not None else -9999, 'OUTPUT': out_path}
params = {k: v for k, v in params.items() if v not in (None, [])}
params['INPUT_RASTER'] = rname
processing.run('native:reclassifybytable', params)
layer = QgsRasterLayer(out_path, base)
if not layer.isValid():
    raise ValueError('reclassify produced no raster: ' + out_path)
prj.addMapLayer(layer)
result = {'raster': rname, 'table': params.get('TABLE'), 'added': layer.name(), 'path': out_path}`,
};

// Actions that change what another agent would read back from this instance
// (project state, layouts, layer styling). Reads and exports stay
// unlocked on purpose: parallel rendering is the whole point of the shard API.
// An entry may be a plain action or { action, when(args) } for a sub-op.
export const MUTATING = {
  qgis_project: ['open', 'save', 'save_as', 'set_crs'],
  qgis_layer: ['add', 'create', 'remove', 'visibility', 'crs', 'style', 'symbol',
    'classify', 'style_multi', 'style_rule', 'labels', 'annotate', 'reproject'],
  qgis_feature: ['add', 'update', 'delete', 'field_add', 'field_calc',
    'field_delete', 'field_rename'],
  qgis_layout: ['create', 'add_item', 'update_item', 'legend_edit', 'align'],
}

export const lockOwner = (exec) => {
  const agent = exec && exec.agent
  return (agent && (agent.name || agent.id)) || 'dsh'
}

export function isMutating(tool, action, args) {
  const list = MUTATING[tool]
  if (!list) return false
  return list.some((entry) => (typeof entry === 'string'
    ? entry === action
    : entry.action === action && (!entry.when || entry.when(args))))
}

// ---- Permission scope -------------------------------------------------------
// read   looks and renders, never writes: no project change, no file written,
//        no Python. Export takes a path, so it counts as a write.
// write  the default: edit the project, export, run algorithms. Destructive and
//        out-of-project actions stay out of reach.
// danger everything, including delete, opening/saving arbitrary projects,
//        plugin instructions, and raw PyQGIS.
export const SCOPES = ['read', 'write', 'danger']

export const READ_ONLY_ACTIONS = new Set([
  'qgis_project:info',
  'qgis_layer:list', 'qgis_layer:info', 'qgis_layer:fields',
  'qgis_feature:query', 'qgis_feature:select', 'qgis_feature:select_by_location',
  'qgis_feature:selected', 'qgis_feature:table',
  'qgis_layout:list', 'qgis_layout:info',
  'qgis_analysis:list', 'qgis_analysis:help',
  'qgis_map:render', 'qgis_map:set_extent', 'qgis_map:zoom_to_layer', 'qgis_map:screenshot',
  'qgis_plugin:status', 'qgis_plugin:log', 'qgis_plugin:lock',
])

/** Actions that need the widest scope: destructive, out-of-project, or raw code. */
export const DANGER_ACTIONS = new Set([
  'qgis_project:open', 'qgis_project:save_as',
  'qgis_layer:remove',
  'qgis_feature:delete', 'qgis_feature:field_delete',
  'qgis_plugin:restart',
  'execute_qgis_sync:*', 'submit_qgis_async:*',
])

/** Actions that write files but do not damage the project. */
export const WRITE_ACTIONS = new Set([
  'qgis_layer:export', 'qgis_layer:export_table',
  'qgis_layout:export', 'qgis_layout:export_atlas',
])

/** What the given call needs: 'read' | 'write' | 'danger'. */
export function requiredScope(tool, action, args) {
  const key = `${tool}:${action}`
  if (DANGER_ACTIONS.has(key) || DANGER_ACTIONS.has(`${tool}:*`)) return 'danger'
  if (tool === 'qgis_plugin' && action === 'lock' && args?.op === 'release') return 'write'
  if (tool === 'qgis_plugin' && action === 'lock' && args?.op === 'acquire') return 'write'
  if (READ_ONLY_ACTIONS.has(key)) return 'read'
  if (WRITE_ACTIONS.has(key)) return 'write'
  if (isMutating(tool, action, args)) return 'write'
  return isUnder(key) ? 'write' : 'read'
}

function isUnder(key) {
  // Anything not explicitly listed above still changes something unless it is a
  // `list`/`info`/`help` read; treating it as a write is the safe default.
  const [, action = ''] = key.split(':')
  return !/^(list|info|help|query|table|selected|describe|status|log|render|screenshot)$/.test(action)
}

/**
 * A shard plan is the resume record for `tasks[]`: one JSON file naming each
 * shard and how far it got. Writing it here (and merging status later) means a
 * failed group can be resubmitted without re-running the shards that finished.
 */
export function readPlan(file) {
  if (!file || !existsSync(file)) return { shards: {} }
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    return { shards: (raw && typeof raw.shards === 'object' && raw.shards) || {} }
  } catch (e) {
    throw new Error(`cannot read the plan file ${file}: ${e && e.message ? e.message : String(e)}`)
  }
}

export function writePlan(file, plan) {
  if (!file) return false
  try {
    const dir = dirname(file)
    if (dir) mkdirSync(dir, { recursive: true })
    writeFileSync(file, JSON.stringify(plan, null, 2))
    return true
  } catch (e) {
    throw new Error(`cannot write the plan file ${file}: ${e && e.message ? e.message : String(e)}`)
  }
}

/** Shards already finished in the plan survive a resubmission. */
export function pendingShards(tasks, plan, resume) {
  const shards = (plan && plan.shards) || {}
  if (!resume) return { run: tasks, skip: [] }
  const run = []
  const skip = []
  for (const t of tasks) {
    const name = String((t && t.name) || '')
    const done = name && shards[name] && /^(completed|done)$/.test(String(shards[name].status || ''))
    if (done) skip.push(name)
    else run.push(t)
  }
  return { run, skip }
}

const SCOPE_RANK = { read: 0, write: 1, danger: 2 }

/** null when the call is allowed, otherwise the message the model reads. */
export function scopeRefusal(scope, tool, action, args) {
  const need = requiredScope(tool, action, args)
  const have = SCOPES.includes(scope) ? scope : 'write'
  if (SCOPE_RANK[need] <= SCOPE_RANK[have]) return null
  const label = action ? `${tool} ${action}` : tool
  const what = need === 'danger'
    ? 'that action can destroy data or run arbitrary Python'
    : 'that action writes to the project or to disk'
  const redirect = tool === 'execute_qgis_sync' || tool === 'submit_qgis_async'
    ? ' For a read-only look at the same session, `qgis_plugin status` needs no scope.'
    : ''
  return `${label} is blocked: ${what}, and the current permission scope is "${have}". ` +
    'This bundle cannot open a dialog itself. Tell the user which call is blocked and why, ' +
    `and ask them (ask_user_question) to switch the scope to "${need}" in the composer scope ` +
    `selector or in Settings; the switch takes effect on your very next call, so retry then.${redirect} ` +
    'Reads, renders and the audit log are never blocked.'
}

export function assertScope(scope, tool, action, args) {
  const message = scopeRefusal(scope, tool, action, args)
  if (message) {
    const err = new Error(message)
    err.code = 'SCOPE_DENIED'
    throw err
  }
}

/** Split an operator-typed list ("a; b", "a, b", newlines) into entries. */
export function parseList(value) {
  return String(value || '')
    .split(/[;,\n]+/)
    .map((one) => one.trim())
    .filter(Boolean)
}

/** True when `target` sits inside one of `dirs` (no dirs = the rule is off). */
export function pathAllowed(target, dirs) {
  const list = parseList(dirs)
  if (!list.length) return true
  const wanted = String(target || '').trim().replace(/^"|"$/g, '')
  if (!wanted) return true
  const norm = (one) => posix.normalize(String(one || '').replace(/\\/g, '/')).replace(/\/$/, '').toLowerCase()
  const here = norm(wanted)
  return list.some((dir) => {
    const base = norm(dir)
    return here === base || here.startsWith(base + '/')
  })
}

/** Algorithm patterns also split on spaces: `native:* grass:r.*` reads as two. */
export function parsePatterns(value) {
  return String(value || '')
    .split(/[;,\s]+/)
    .map((one) => one.trim())
    .filter(Boolean)
}

/** True when `id` matches one of the patterns (`native:*` allows the prefix). */
export function algorithmAllowed(id, patterns) {
  const list = parsePatterns(patterns)
  if (!list.length) return true
  const name = String(id || '').trim().toLowerCase()
  if (!name) return true
  return list.some((raw) => {
    const one = raw.toLowerCase()
    if (one.endsWith('*')) return name.startsWith(one.slice(0, -1))
    return name === one
  })
}

/** null when the call is inside the operator's narrowing rules, else the message. */
export function allowRefusal(tool, action, args, allowPaths, allowAlgorithms) {
  const label = action ? `${tool} ${action}` : tool
  const algo = args && args.algorithm
  if (algo && !algorithmAllowed(algo, allowAlgorithms)) {
    return `${label}: algorithm "${algo}" is not on this session's allowlist ` +
      `(${parsePatterns(allowAlgorithms).join(', ')}). Ask the user (ask_user_question) to add it ` +
      'in Settings, or run one that is listed; QGIS_LIVE_ALLOW_ALGORITHMS sets the same rule.'
  }
  // A batch carries one algorithm per item, so the top-level check is not enough.
  if (args && Array.isArray(args.runs)) {
    for (const one of args.runs) {
      const id = one && typeof one === 'object' ? one.algorithm : null
      if (id && !algorithmAllowed(id, allowAlgorithms)) {
        return `${label}: algorithm "${id}" is not on this session's allowlist ` +
          `(${parsePatterns(allowAlgorithms).join(', ')}). Ask the user (ask_user_question) to add it ` +
          'in Settings, or run one that is listed; QGIS_LIVE_ALLOW_ALGORITHMS sets the same rule.'
      }
    }
  }
  const targets = []
  if (args && typeof args.path === 'string') targets.push(args.path)
  if (args && typeof args.output === 'string') targets.push(args.output)
  if (args && Array.isArray(args.paths)) {
    // `paths[]` may be file names or {path, name, crs_file} objects.
    for (const one of args.paths) {
      const p = typeof one === 'string' ? one : one && one.path
      if (typeof p === 'string') targets.push(p)
    }
  }
  for (const one of targets) {
    if (!pathAllowed(one, allowPaths)) {
      return `${label}: "${one}" is outside the directories this session may write ` +
        `(${parseList(allowPaths).join(', ')}). Ask the user (ask_user_question) to widen them ` +
        'in Settings, or write under one of those; QGIS_LIVE_ALLOW_PATHS sets the same rule.'
    }
  }
  return null
}

export function assertAllow(tool, action, args, allowPaths, allowAlgorithms) {
  const message = allowRefusal(tool, action, args, allowPaths, allowAlgorithms)
  if (message) {
    const err = new Error(message)
    err.code = 'ALLOW_DENIED'
    throw err
  }
}

// Batch: one tool call = one pyeval round-trip even for N entries.
// A per-tool `action` spec decides which array key batches and where a string
// entry is assigned (e.g. layers: ["A","B"] -> P['layer'] = "A" / "B").
export const BATCH_SPEC = {
  'qgis_layer:add': { key: 'paths', assign: 'path' },
  'qgis_layer:export': { key: 'layers', assign: 'layer', perPath: true },
  'qgis_layer:style': { key: 'layers', assign: 'layer' },
  'qgis_layer:symbol': { key: 'layers', assign: 'layer' },
  'qgis_layer:classify': { key: 'layers', assign: 'layer' },
  'qgis_feature:query': { key: 'layers', assign: 'layer' },
  'qgis_feature:select': { key: 'layers', assign: 'layer' },
  'qgis_feature:select_by_location': { key: 'layers', assign: 'layer' },
  'qgis_feature:update': { key: 'layers', assign: 'layer' },
  'qgis_feature:delete': { key: 'layers', assign: 'layer' },
  'qgis_feature:field_add': { key: 'specs' },
  'qgis_feature:field_calc': { key: 'specs' },
  'qgis_feature:field_delete': { key: 'specs' },
  'qgis_feature:field_rename': { key: 'specs' },
  'qgis_analysis:run': { key: 'runs' },
  'qgis_layout:add_item': { key: 'items' },
  'qgis_layout:update_item': { key: 'updates' },
  'qgis_layout:export': { key: 'layouts', assign: 'layout', formats: true },
  'qgis_layout:export_atlas': { key: 'layouts', assign: 'layout', formats: true },
};

// Args an action cannot run without. Checked before the round-trip so a wrong
// first call costs a sentence, not a QGIS call plus a Python KeyError. Each
// entry is a list of alternatives: every group must have one present key.
export const REQUIRED_ARGS = {
  'qgis_project:open': [['path']],
  'qgis_project:save_as': [['path']],
  'qgis_project:set_crs': [['crs', 'crs_file']],
  'qgis_layer:add': [['path', 'paths']],
  'qgis_layer:export': [['layer', 'layers']],
  'qgis_layout:create': [['layout_name', 'layout']],
  'qgis_layout:add_item': [['layout_name', 'layout'], ['kind']],
  'qgis_layout:update_item': [['layout_name', 'layout'], ['index', 'uuid']],
  'qgis_analysis:run': [['algorithm']],
  'qgis_layout:export_atlas': [['layout_name', 'layout', 'layouts']],
  'qgis_layout:align': [['layout_name', 'layout'], ['align']],
  'qgis_layout:legend_edit': [['layout_name', 'layout'], ['op']],
  'qgis_feature:select_by_location': [['layer', 'layers'], ['source_layer']],
  'qgis_layer:raster_style': [['layer', 'layers']],
};

// Parameters that a batch list supplies per item, so the top-level argument is
// optional when the list is present (runs=[{algorithm,…}], items=[{kind,…}]).
const PER_ITEM_ARGS = {
  'qgis_analysis:run': ['algorithm'],
  'qgis_layout:add_item': ['kind'],
  'qgis_layout:update_item': ['index', 'uuid'],
};

export function checkRequired(tool, action, a) {
  const key = tool + ':' + action;
  const groups = REQUIRED_ARGS[key];
  if (!groups) return;
  const spec = BATCH_SPEC[key];
  const batching = Boolean(spec && Array.isArray(a?.[spec.key]) && a[spec.key].length > 0);
  const perItem = new Set(batching ? PER_ITEM_ARGS[key] || [] : []);
  const present = (k) => a[k] !== undefined && a[k] !== null && String(a[k]).trim() !== '';
  for (const group of groups) {
    if (group.some(present)) continue;
    if (group.some((k) => perItem.has(k))) continue;
    const names = group.map((k) => `"${k}"`).join(' or ');
    throw new Error(`${tool} ${action}: missing parameter ${names} — pass it (or the matching batch list); see the tool description`);
  }
}

// Shape rules a batch item can violate. A batch runs item by item, so an item that
// fails halfway leaves the earlier ones behind; the model retries and duplicates them.
// These checks run before the round-trip, so a malformed batch changes nothing.
const KINDS = new Set(['map', 'legend', 'scalebar', 'north_arrow', 'text', 'rect',
  'swatch', 'graticule', 'table']);

const PREFLIGHT = {
  'qgis_layout:add_item': (item, i) => {
    const it = typeof item === 'string' ? { kind: item } : item || {};
    const kind = String(it.kind ?? '');
    const at = `item ${i + 1}`;
    // A batch runs item by item: an unknown kind used to add every earlier item and then
    // fail, so the caller saw an error while half the rows were already on the page.
    if (!KINDS.has(kind)) {
      return `${at}: unknown kind "${kind}" - one of ${[...KINDS].join(', ')}`;
    }
    if (kind === 'scalebar' && (it.width != null || it.height != null)) {
      return `${at}: kind=scalebar sizes itself from the linked map (segments/units_per_segment) — drop width/height`;
    }
    if (kind === 'rect' && (it.width == null || it.height == null)) {
      return `${at}: kind=rect needs width and height in mm (e.g. 160 and 100)`;
    }
    return null;
  },
};

/** First problem in a batch, or null. Exported for tests. */
export function preflightBatch(tool, action, items) {
  const check = PREFLIGHT[tool + ':' + action];
  if (!check || !Array.isArray(items)) return null;
  for (let i = 0; i < items.length; i += 1) {
    const problem = check(items[i], i);
    if (problem) return problem;
  }
  return null;
}

export function batchItems(args, spec) {
  const raw = args?.[spec.key];
  if (!Array.isArray(raw) || raw.length === 0) return null;
  if (spec.perPath) {
    // several layers into one `path` would overwrite each other -> per-layer file
    const p0 = args?.path;
    if (p0 && raw.length > 1) {
      const m = /^(.*?)(\.[^./\\]+)$/.exec(String(p0));
      const stem = m ? m[1] : String(p0);
      const ext = m ? m[2] : '';
      return raw.map((it) => {
        const name = typeof it === 'string' ? it : it?.layer;
        const safe = String(name ?? 'layer').replace(/[\\/:*?"<>|]/g, '_');
        const path = stem + '_' + safe + ext;
        return typeof it === 'string' ? { layer: it, path } : { ...it, path };
      });
    }
    return raw.slice();
  }
  if (!spec.formats) return raw.slice();
  const fmts = Array.isArray(args?.formats) && args.formats.length ? args.formats : null;
  if (!fmts) return raw.slice();
  const out = [];
  // One explicit `path` cannot hold two formats: tag it per format, the same way the
  // payload does when it loops by itself (a PDF in sheet.png is a trap).
  const tag = (p, f) => {
    const m = /^(.*?)(\.[^./\\]+)?$/.exec(String(p));
    const stem = m ? m[1] : String(p);
    return stem + '-' + f + '.' + f;
  };
  const shared = fmts.length > 1 && typeof args?.path === 'string' && args.path ? args.path : null;
  for (const it of raw) {
    for (const f of fmts) {
      const extra = shared ? { format: f, path: tag(shared, f) } : { format: f };
      out.push(typeof it === 'string' ? { [spec.assign]: it, ...extra } : { ...it, ...extra });
    }
  }
  return out;
}

export function batchBody(body, spec) {
  // The action body becomes a function so it keeps its own indentation no matter
  // what the loop scaffolding above it looks like. Inlining it directly was the
  // bug: any statement at the loop's 2-space level followed by the body's 4-space
  // lines swallowed the body into the previous `if`, or raised IndentationError.
  const wrapped = body
    .split('\n')
    .map((line) => (line.length ? '  ' + line : line))
    .join('\n');
  let setItem = '  P.update(_it_)';
  if (spec.assign === 'layout') {
    setItem = "  if isinstance(_it_, str):\n    P['layout'] = _it_\n    P['layout_name'] = _it_\n  else:\n    P.update(_it_)";
  } else if (spec.assign) {
    setItem = "  if isinstance(_it_, str):\n    P['" + spec.assign + "'] = _it_\n  else:\n    P.update(_it_)";
  }
  return `
def _one_():
${wrapped}
  return result

_items_ = P.get('${spec.key}') or []
_orig_ = dict(P)
_parts_ = []
for _it_ in _items_:
  P.clear()
  P.update(_orig_)
  P.pop('${spec.key}', None)
${setItem}
  if P.get('layout') is None and P.get('layout_name') is not None:
    P['layout'] = P['layout_name']
  if P.get('layout_name') is None and P.get('layout') is not None:
    P['layout_name'] = P['layout']
  _parts_.append(_one_())
result = {'count': len(_parts_), 'results': _parts_}
`;
}

/** PRELUDE + the call's parameters: every body — and execute_qgis_sync — starts from it. */
const preludeFor = (params) => PRELUDE.replace('__PARAMS__', JSON.stringify(JSON.stringify(params || {})));

/**
 * One word for "how did the job end", shaped like the harness's own job
 * outcomes (`completed | killed | failed`) instead of our internal statuses.
 * @param status - a task's `status` field.
 * @returns the matching outcome word.
 */
export function taskOutcome(status) {
  switch (String(status || '')) {
    case 'done': return 'completed'
    case 'error': return 'failed'
    case 'cancelled': return 'killed'
    case 'running': return 'running'
    case 'queued': return 'queued'
    default: return String(status || 'unknown')
  }
}

// `extent: [xmin, ymin, xmax, ymax]` is the shape a model reaches for, but the
// bodies read the four scalars. Convert once here so the documented alias is real
// instead of silently ignored (it was: render framed the project and said nothing).
export function withExtent(args) {
  const a = args && typeof args === 'object' ? args : {}
  const e = Array.isArray(a.extent) ? a.extent : null
  if (!e || e.length !== 4) return a
  if (e.some((v) => typeof v !== 'number' || !Number.isFinite(v))) return a
  const out = { ...a }
  if (a.xmin === undefined) out.xmin = e[0]
  if (a.ymin === undefined) out.ymin = e[1]
  if (a.xmax === undefined) out.xmax = e[2]
  if (a.ymax === undefined) out.ymax = e[3]
  return out
}

export function registerConsolidatedTools(deps) {
  const { registerTool, run: runRaw, runCmd: runCmdRaw, stringOutput, asText,
    scope, restartInstance, allowPaths, allowAlgorithms } = deps;
  // Set by withWriteLock for the duration of one mutating call. The lease rides inside
  // the command that needs it, so the plugin can take and drop it in the same request.
  let _lease = null
  const run = (code, signal, opts) => runRaw(code, signal, _lease ? { ...(opts || {}), lock: _lease } : opts)
  const runCmd = (type, args, signal) => (type === 'write_lock' || !_lease
    ? runCmdRaw(type, args, signal)
    : runCmdRaw(type, { ...(args || {}), lock: _lease }, signal))
  // `scope` is a getter in the live bundle (so the pill applies without a reload)
  // and a plain string in older builds / tests. Accept both.
  const activeAllowPaths = () => (typeof allowPaths === 'function' ? allowPaths() : (allowPaths || ''));
  const activeAllowAlgorithms = () => (typeof allowAlgorithms === 'function' ? allowAlgorithms() : (allowAlgorithms || ''));
  const activeScope = () => {
    const raw = typeof scope === 'function' ? scope() : scope;
    return SCOPES.includes(raw) ? raw : 'write';
  };
  // ---------------- core (synchronous pyeval + async task channel)
  registerTool({
    name: 'execute_qgis_sync',
    description: 'Run PyQGIS on the live project (main thread, sync). `code` is the only input; `prj` and `P` are in scope and `result` is the return value. Failures read "Type: body (hint)" - rewrite the call instead of retrying, since QGIS 3 names moved in 4. Prefer the qgis_* tools.',
    parameters: {
      type: 'object',
      properties: { code: { type: 'string', description: 'PyQGIS; set `result` (or end on an expression)' } },
      required: ['code'],
    },
    output: stringOutput,
    async execute(args, exec) {
      assertScope(activeScope(), 'execute_qgis_sync', '', args);
      // The docs promise `prj`, `P` and `_prj_extent()`; without the prelude this call
      // used to fail with `NameError: prj` and push the agent into writing its own .py.
      const code = String(args?.code ?? '').replace(/^\uFEFF/, '');
      if (/\b(?:initQgis|QgsApplication)\s*\(/.test(code)) {
        throw new Error('execute_qgis_sync runs inside the running QGIS instance: do not call '
          + 'initQgis()/QgsApplication() (it would start a second QGIS). Use `prj`, `iface` '
          + 'or `QgsProject.instance()`; for a standalone script use ops_bash with the QGIS Python.');
      }
      return asText(await run(preludeFor({}) + code, exec?.signal));
    },
  });

  registerTool({
    name: 'submit_qgis_async',
    description: 'Run pure Python on a worker thread. `code` runs one task; `tasks=[{name,code}]` with `max_workers` (default 4, max 32) runs a pool and returns ids to poll with check_qgis_task. No QGIS objects and no `prj` - I/O and per-file work only, polling `dsh_should_stop()` between files. Minutes-long work belongs here. `plan` names a JSON file: `resume:true` skips the shards it marks completed, so a failed group continues instead of restarting.',
    parameters: {
      type: 'object',
      properties: {
        code: { type: 'string', description: 'one task body' },
        tasks: { type: 'array', items: { type: 'object', additionalProperties: true }, description: 'pool: [{name,code}]' },
        max_workers: { type: 'integer', description: 'pool size (default 4, max 32)' },
        plan: { type: 'string', description: 'JSON shard file; check_qgis_task writes it back' },
        resume: { type: 'boolean', description: 'skip shards the plan marks completed' },
      },
      required: [],
    },
    output: stringOutput,
    async execute(args, exec) {
      assertScope(activeScope(), 'submit_qgis_async', '', args);
      const shardSource = [args?.code]
        .concat(Array.isArray(args?.tasks) ? args.tasks.map((t) => (t && t.code) || '') : [])
        .filter((c) => typeof c === 'string').join('\n');
      if (/initQgis\s*\(|QgsApplication\s*\(/.test(shardSource)) {
        throw new Error('submit_qgis_async runs worker threads inside the live instance: '
          + 'initQgis()/QgsApplication() there kills the instance and every later call fails with "no QGIS". '
          + 'QGIS objects belong on the main thread - use execute_qgis_sync or a structured qgis_* tool. '
          + 'Do not write a .py file and start a second QGIS either: this driver is the only supported path.');
      }
      const target = await deps.resolve();
      const group = Array.isArray(args?.tasks)
        ? args.tasks.filter((t) => t && typeof t.code === 'string' && t.code.trim())
        : [];
      if (group.length) {
        const workers = Math.max(1, Math.min(Number(args?.max_workers) || 4, 32));
        const planFile = typeof args?.plan === 'string' ? args.plan.trim() : '';
        const plan = planFile ? readPlan(planFile) : null;
        const picked = plan ? pendingShards(group, plan, args?.resume === true) : { run: group, skip: [] };
        if (!picked.run.length) {
          return asText({ tasks: [], count: 0, skipped: picked.skip, plan: planFile || null,
            note: 'every shard in the plan is already completed; delete the plan or pass resume:false to redo them' });
        }
        const submit = picked.run;
        if (plan) {
          for (const t of submit) {
            plan.shards[String(t.name || '')] = { status: 'queued', task_id: null, started: new Date().toISOString() };
          }
          writePlan(planFile, plan);
        }
        try {
          const started = await deps.callRaw('/api/pyeval_group', 'POST', { tasks: submit, max_workers: workers }, exec?.signal, target);
          if (plan) {
            const byName = new Map((started && started.tasks ? started.tasks : []).map((t) => [String(t.name || ''), t.task_id]));
            for (const t of submit) {
              const key = String(t.name || '');
              if (byName.has(key)) plan.shards[key] = { ...(plan.shards[key] || {}), status: 'queued', task_id: byName.get(key) || null };
            }
            writePlan(planFile, plan);
          }
          return asText(picked.skip.length ? { ...started, skipped: picked.skip, plan: planFile } : started);
        } catch (e) {
          if (!/not found|unsupported endpoint|不支持/i.test(String(e && e.message))) throw e;
          // Older plugin without the group endpoint: submit each shard on its own.
          const started = await Promise.all(submit.map(async (t) => {
            const r = await deps.callRaw('/api/pyeval_async', 'POST', { code: String(t.code) }, exec?.signal, target);
            return { name: t.name || '', ...(r && typeof r === 'object' ? r : { result: r }) };
          }));
          return asText({ tasks: started, count: started.length, note: 'plugin has no /api/pyeval_group; submitted individually (no concurrency cap)' });
        }
      }
      const code = String(args?.code ?? '');
      if (!code.trim()) throw new Error('give code or tasks');
      return asText(await deps.callRaw('/api/pyeval_async', 'POST', { code }, exec?.signal, target));
    },
  });

  registerTool({
    name: 'check_qgis_task',
    description: 'Poll or stop background tasks: `task_id` or `task_ids[]`, snapshots, so polling twice is safe; `wait:true` blocks until every id is terminal or `timeout_ms` (default 30000, max 180000) passes. Each task carries `outcome` (completed/failed/killed/running/queued) beside `status`. `cancel:true` stops instead and reports `stopped_by`: queue (never ran), cooperative (next `dsh_should_stop()`), uninterruptible (inside a C++ algorithm - wait, or qgis_plugin restart). `plan` merges outcomes into the shard file.',
    parameters: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        task_ids: { type: 'array', items: { type: 'string' }, description: 'batch of ids' },
        wait: { type: 'boolean', description: 'block until terminal or timeout_ms' },
        timeout_ms: { type: 'integer', description: 'wait budget (default 30000, max 180000)' },
        cancel: { type: 'boolean', description: 'stop instead of polling' },
        plan: { type: 'string', description: 'merge outcomes into the shard file' },
      },
      required: [],
    },
    output: stringOutput,
    async execute(args, exec) {
      const target = await deps.resolve();
      const many = Array.isArray(args?.task_ids) ? args.task_ids.filter((t) => typeof t === 'string' && t.trim()) : [];
      if (args?.cancel === true) {
        const ids = many.length ? many : (String(args?.task_id ?? '').trim() ? [String(args.task_id).trim()] : []);
        if (!ids.length) throw new Error('cancel needs task_id or task_ids');
        return asText(await deps.callRaw('/api/task_cancel', 'POST', { task_ids: ids }, exec?.signal, target));
      }
      const readOne = async (id) => {
        try {
          const r = await deps.callRaw('/api/tasks/' + encodeURIComponent(id), 'GET', null, exec?.signal, target);
          const one = r && typeof r === 'object' ? { task_id: id, ...r } : { task_id: id, result: r };
          return { ...one, outcome: taskOutcome(one.status) };
        } catch (e) {
          return { task_id: id, status: 'error', outcome: 'failed', error: e?.message || String(e) };
        }
      };
      const ids = many.length ? many : (String(args?.task_id ?? '').trim() ? [String(args.task_id).trim()] : []);
      if (!ids.length) throw new Error('give task_id or task_ids');
      const planFile = typeof args?.plan === 'string' ? args.plan.trim() : '';
      // A finished shard is the only thing worth remembering: writing running
      // states back would make the plan look further along than it is.
      const mergePlan = (tasks) => {
        if (!planFile) return null;
        const plan = readPlan(planFile);
        let touched = 0;
        for (const one of (Array.isArray(tasks) ? tasks : [tasks])) {
          if (!one) continue;
          const key = Object.keys(plan.shards).find((name) => plan.shards[name] && plan.shards[name].task_id
            && plan.shards[name].task_id === one.task_id);
          if (!key) continue;
          plan.shards[key] = {
            ...plan.shards[key],
            status: one.outcome || one.status || 'unknown',
            finished: ['completed', 'failed', 'killed'].includes(String(one.outcome)) ? new Date().toISOString() : undefined,
            error: one.error || undefined,
          };
          touched += 1;
        }
        if (touched) writePlan(planFile, plan);
        return { file: planFile, updated: touched };
      };
      if (args?.wait === true) {
        // ops_bash waits for a job the same way; a poll loop here keeps the
        // model from burning a round-trip per second of a long shard.
        const budget = Math.max(1000, Math.min(Number(args?.timeout_ms) || 30000, 180000));
        const start = Date.now();
        const terminal = (t) => ['done', 'error', 'cancelled'].includes(String(t?.status));
        let tasks = await Promise.all(ids.map(readOne));
        while (!tasks.every(terminal) && Date.now() - start < budget) {
          if (exec?.signal?.aborted) break;
          await new Promise((r) => setTimeout(r, 400));
          tasks = await Promise.all(ids.map(readOne));
        }
        return asText({
          timed_out: !tasks.every(terminal),
          waited_ms: Date.now() - start,
          count: tasks.length,
          tasks,
          plan: mergePlan(tasks),
        });
      }
      if (many.length) {
        const tasks = await Promise.all(many.map(readOne));
        return asText(planFile ? { count: tasks.length, tasks, plan: mergePlan(tasks) } : tasks);
      }
      const one = await readOne(String(args.task_id).trim());
      return asText(planFile ? { ...one, plan: mergePlan(one) } : one);
    },
  });

  /**
   * Serialise project-changing calls behind the plugin's instance write lease.
   *
   * Why: two agents editing one QGIS do not crash each other, they silently
   * overwrite each other (one renames a layout while the other exports it).
   * A lease expires on its own, so a killed agent cannot lock the instance.
   */
  // Parallel agents used to collide here: whoever lost the race got an error and had to
  // guess when to retry. Waiting behind the lease turns that into serial writes, which is
  // the only ordering one QGIS instance can hold anyway (see docs/DETAIL.md).
  const LOCK_WAIT_MS = Math.max(0, Math.min(Number(process.env.QGIS_LIVE_LOCK_WAIT_MS ?? 15000) || 0, 180000))
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  async function withWriteLock(tool, action, args, exec, fn) {
    if (!tool || !isMutating(tool, action, args)) return fn()
    const lease = { owner: lockOwner(exec), ttl: 120, reason: `${tool} ${action}` }
    const deadline = Date.now() + LOCK_WAIT_MS
    for (;;) {
      const previous = _lease
      _lease = lease
      try {
        return await fn()
      } catch (e) {
        const msg = String((e && e.message) || e)
        // The plugin refused before touching the project: nothing to undo, just queue.
        if (!/write lease is held|write lease busy|lock_busy/i.test(msg)) throw e
        if (Date.now() >= deadline) {
          throw new Error(`${tool} ${action}: ${msg.replace(/^.*?write lease is held by /i, 'another agent (')}; the wait budget (${Math.round(LOCK_WAIT_MS / 1000)}s) ran out — retry, or raise QGIS_LIVE_LOCK_WAIT_MS. Reads are never blocked.`)
        }
        await sleep(250)
      } finally {
        _lease = previous
      }
    }
  }

  // Exporting a real layout at 200+ dpi legitimately takes longer than the 10 s main-thread
  // default; without a bigger budget the agent escapes to a hand-written .py and a second
  // QGIS process, which is exactly what we do not want.
  // Anything that can legitimately run past the 6 s default budget for one pyeval:
  // rendering, Processing, and writing a whole layer out. zonal_stats and reclassify
  // run Processing too, so they get the same allowance as a plain run.
  const HEAVY_ACTIONS = new Set(['qgis_layout:export', 'qgis_layout:export_atlas',
    'qgis_analysis:run', 'qgis_analysis:zonal_stats', 'qgis_analysis:reclassify',
    'qgis_layer:export', 'qgis_layer:export_table', 'qgis_project:save_as',
    'qgis_project:open']);
  // Tools whose writes change project structure (layers, layouts, items). The plugin
  // keeps the snapshots in its interpreter namespace, so they survive between calls.
  const SNAP_ACTIONS = new Set([
    // Not qgis_project:open - undoing an open would strip the project that was opened.
    'qgis_layer:add', 'qgis_layer:create', 'qgis_layer:remove', 'qgis_layer:reproject',
    'qgis_analysis:run', 'qgis_analysis:reclassify',
    'qgis_layout:create', 'qgis_layout:add_item', 'qgis_layout:update_item',
    'qgis_layout:align', 'qgis_layout:legend_edit',
  ]);
  // A nested mutating call must not inherit the outer lease as its own to restore.
  const call = async (body, args, exec, opts, tool) => {
    // args may be frozen — work on a shallow copy.
    const a = args ? { ...args } : {};
    // `layout` and `layout_name` are used interchangeably by different bodies.
    if (a.layout === undefined && a.layout_name !== undefined) a.layout = a.layout_name;
    if (a.layout_name === undefined && a.layout !== undefined) a.layout_name = a.layout;
    // `extent: [xmin, ymin, xmax, ymax]` is the same box as the four numbers.
    if (Array.isArray(a.extent) && a.extent.length === 4 && a.xmin === undefined) {
      [a.xmin, a.ymin, a.xmax, a.ymax] = a.extent.map(Number);
    }
    // One layout + several formats is a batch too — otherwise the second format is
    // silently dropped (the single-layout body only reads `format`).
    if (tool === 'qgis_layout' && a.action === 'export' && !a.layouts && a.layout
      && Array.isArray(a.formats) && a.formats.length > 1) {
      a.layouts = [a.layout];
      delete a.layout;
      delete a.layout_name;
    }
    // `label_field` is the name `annotate` uses for the same argument.
    if (a.field === undefined && a.label_field !== undefined) a.field = a.label_field;
    if (tool) checkRequired(tool, String(a.action ?? ''), a);
    const scopeChecked = String(a.action ?? '');
    assertScope(activeScope(), tool, scopeChecked, a);
    assertAllow(tool, scopeChecked, a, activeAllowPaths(), activeAllowAlgorithms());
    const spec = tool ? BATCH_SPEC[tool + ':' + String(a.action ?? '')] : null;
    const items = spec ? batchItems(a, spec) : null;
    if (items) {
      const problem = preflightBatch(tool, String(a.action ?? ''), items);
      if (problem) throw new Error(`${tool} ${String(a.action ?? '')}: nothing was changed — ${problem}; fix the items and retry`);
    }
    const payload = items ? batchBody(body, spec) : body;
    if (items) a[spec.key] = items;
    const action = String(a.action ?? '');
    // Every project-mutating call first records what the project looked like, so
    // `qgis_project action=undo` can put the structure back. One pyeval, no extra round trip.
    // Only an action that can add, remove or move something is worth a snapshot: an
    // export or a colour change used to consume one, so the next undo reported success
    // while reverting nothing.
    const snapshotted = SNAP_ACTIONS.has(tool + ':' + action);
    const guard = snapshotted ? `_snap_take(${JSON.stringify(`${tool} ${action}`)})\n` : '';
    const code = preludeFor(a) + guard + payload;
    const budget = HEAVY_ACTIONS.has(tool + ':' + action) ? 120 : undefined;
    return withWriteLock(tool, action, a, exec,
      async () => asText(await run(code, exec?.signal, budget ? { ...(opts || {}), budget } : opts)));
  };

  // ---------------- project
  registerTool({
    name: 'qgis_project',
    description: 'Project state. `info` needs nothing (it reports `undo_steps`); `open`/`save_as` need `path`, `set_crs` needs `crs` or `crs_file`. `undo` reverts the project structure of the last write (added layers, layouts, items; edited rects and map extents) and says in `not_undone` what it cannot restore. A fresh headless instance is empty - `info` first.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['info', 'open', 'save', 'save_as', 'set_crs', 'undo'] },
        path: { type: 'string', description: 'open: .qgs/.qgz; save_as: destination' },
        crs: { type: 'string' },
        crs_file: { type: 'string', description: 'WKT from .prj/.wkt' },
        steps: { type: 'integer', description: 'undo: how many writes back (default 1, max 10)' },
      },
      required: ['action'],
    },
    output: stringOutput,
    async execute(args, exec) { return call(PROJECT_BODY[args?.action], args, exec, undefined, 'qgis_project'); },
  });

  // ---------------- layer
  registerTool({
    name: 'qgis_layer',
    description: 'Layers. `list` needs nothing: {count,total,truncated,layers}. One layer is `layer`, many `layers[]`, and `add` also takes `paths[]`. `export` writes `<temp>/<layer>.geojson` unless `path` says otherwise; `raster_style` colours one band; `classify` keeps the field values, so a styled layer stays visible. An unresolved name is an error, not a no-op - list first. inline:true adds the image to every later request.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'info', 'fields', 'add', 'create', 'remove', 'visibility', 'crs', 'style', 'symbol', 'classify', 'style_multi', 'style_rule', 'labels', 'annotate', 'reproject', 'raster_style', 'export', 'export_table'] },
        layer: { type: 'string', description: 'from action=list' },
        layers: { type: 'array', items: { type: 'string' }, description: 'batch: one per layer' },
        paths: { type: 'array', items: { type: 'object', additionalProperties: true }, description: 'add: [{path,crs_file,name}]' },
        path: { type: 'string', description: 'add: one file; export: write here (default <temp>/<layer>.geojson)' },
        name: { type: 'string' },
        provider: { type: 'string', enum: ['auto', 'ogr', 'gdal', 'xyz', 'wms'] },
        geometry_type: { type: 'string', enum: ['point', 'line', 'polygon'] },
        crs: { type: 'string' },
        crs_file: { type: 'string', description: 'WKT from .prj/.wkt' },
        fields: { type: 'array', items: { type: 'object', additionalProperties: true }, description: 'create: [{name,type}]' },
        visible: { type: 'boolean' },
        set_project: { type: 'boolean', description: 'also set the project CRS' },
        color: { type: 'string' },
        opacity: { type: 'number' },
        field: { type: 'string' },
        mode: { type: 'string', enum: ['categorized', 'graduated', 'pseudocolor', 'gray', 'rgb'], description: 'classify: categorized (default)|graduated; raster_style: pseudocolor (default)|gray|rgb' },
        width: { type: 'number' },
        outline_color: { type: 'string' },
        outline_width: { type: 'number' },
        rules: { type: 'array', items: { type: 'object', additionalProperties: true }, description: 'style_rule: [{expression,label,color,width,size}]' },
        label_field: { type: 'string' },
        classes: { type: 'integer' },
        colors: { type: 'array', items: { type: 'string' }, description: 'palette #rrggbb (raster_style too)' },
        band: { type: 'integer', description: 'raster_style: band (default 1)' },
        bands: { type: 'array', items: { type: 'integer' }, description: 'raster_style rgb: [red,green,blue]' },
        size: { type: 'number' },
        buffer_size: { type: 'number', description: 'halo in mm' },
        buffer_color: { type: 'string' },
        placement: { type: 'string', enum: ['around_point', 'over_point', 'line', 'horizontal', 'curved'] },
        enabled: { type: 'boolean' },
        target_crs: { type: 'string' },
        output_name: { type: 'string' },
        format: { type: 'string', enum: ['gpkg', 'geojson', 'shp', 'csv', 'json'], description: 'default from the path extension, else geojson' },
        inline: { type: 'boolean', description: 'also return the image inline (it then stays in every later request)' },
        limit: { type: 'integer', description: 'list: default 200, max 1000; check total/truncated' },
      },
      required: ['action'],
    },
    output: stringOutput,
    inlineImages: true,
    async execute(args, exec) { return call(LAYER_BODY[args?.action], args, exec, undefined, 'qgis_layer'); },
  });

  // ---------------- feature
  registerTool({
    name: 'qgis_feature',
    description: 'Features and fields. One layer is `layer`, many `layers[]`, field batches `specs[]` ({field,field_type,expression,new_name}). Writes and deletes need `confirm:true`. `query` returns {count,limit,truncated,total,rows[]}: pass `fields` and a `limit`.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['query', 'table', 'select', 'select_by_location', 'selected', 'add', 'update', 'delete', 'field_add', 'field_calc', 'field_delete', 'field_rename'] },
        layer: { type: 'string', description: 'from qgis_layer list' },
        layers: { type: 'array', items: { type: 'string' }, description: 'batch: one per layer' },
        expression: { type: 'string' },
        fields: { type: 'array', items: { type: 'string' } },
        limit: { type: 'integer' },
        include_geometry: { type: 'boolean' },
        sort_by: { type: 'string' },
        order: { type: 'string', enum: ['asc', 'desc'] },
        offset: { type: 'integer' },
        mode: { type: 'string', enum: ['replace', 'add', 'remove', 'new'] },
        source_layer: { type: 'string' },
        predicate: { type: 'string', enum: ['intersects', 'within', 'contains', 'touches', 'overlaps', 'crosses', 'disjoint'] },
        distance: { type: 'number' },
        values: { type: 'object', additionalProperties: true },
        geometry_wkt: { type: 'string' },
        confirm: { type: 'boolean', description: 'true to write or delete' },
        field: { type: 'string' },
        field_type: { type: 'string', enum: ['string', 'integer', 'double', 'date', 'datetime'] },
        new_name: { type: 'string' },
        specs: { type: 'array', items: { type: 'object', additionalProperties: true }, description: 'field_*: [{field,field_type,expression,new_name}]' },
      },
      required: ['action'],
    },
    output: stringOutput,
    async execute(args, exec) { return call(FEATURE_BODY[args?.action], args, exec, undefined, 'qgis_feature'); },
  });

  // ---------------- layout
  registerTool({
    name: 'qgis_layout',
    description: 'Print layouts. `list` returns {count,total,truncated,layouts}. `create` needs `layout_name`; `export` with nothing else writes the only layout as PNG and returns {format,file_path,image_path,size_bytes}; `add_item` needs `kind` (width defaults: map 160 mm, legend 60 mm); a map item frames `fit_layer`, or `extent`/xmin..ymax, and reports its `extent` back (an empty one warns); `update_item` takes `index` or `uuid` and can set that extent. inline:true adds the PNG.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'create', 'info', 'add_item', 'update_item', 'legend_edit', 'align', 'export', 'export_atlas'] },
        layout: { type: 'string', description: 'from action=list; optional for export' },
        layout_name: { type: 'string' },
        page_width: { type: 'number' },
        page_height: { type: 'number' },
        index: { type: 'integer', description: 'shifts as items are added - uuid never does' },
        uuid: { type: 'string', description: 'from add_item/info; uuid never shifts the way index does' },
        remove: { type: 'boolean' },
        kind: { type: 'string', enum: ['map', 'legend', 'scalebar', 'north_arrow', 'text', 'rect', 'swatch', 'graticule', 'table'] },
        items: { type: 'array', items: { type: 'object', additionalProperties: true }, description: 'add_item: [{...}], one round-trip' },
        updates: { type: 'array', items: { type: 'object', additionalProperties: true }, description: 'update_item: [{index,x,y,width,height,remove}]' },
        layouts: { type: 'array', items: { type: 'string' }, description: 'export: one file per layout' },
        formats: { type: 'array', items: { type: 'string', enum: ['png', 'pdf'] }, description: 'export: x layouts' },
        background: { type: 'string', description: 'page/map #rrggbb' },
        z: { type: 'number' },
        map: { type: 'integer', description: 'graticule: map item index' },
        step: { type: 'number', description: 'graticule: degrees' },
        labels: { type: 'boolean', description: 'graticule: degree labels' },
        label_size: { type: 'number' },
        shape: { type: 'string', enum: ['circle', 'line', 'polygon'] },
        length: { type: 'number', description: 'swatch line length' },
        line_width: { type: 'number' },
        rows: { type: 'array', items: { type: 'array', items: { type: 'string' } } },
        widths: { type: 'array', items: { type: 'number' } },
        row_height: { type: 'number' },
        header: { type: 'boolean' },
        x: { type: 'number' },
        y: { type: 'number' },
        width: { type: 'number' },
        height: { type: 'number' },
        fit_layer: { type: 'string', description: 'frames this layer, and draws it alone unless `layers` says otherwise' },
        extent: { type: 'array', items: { type: 'number' }, description: 'map item: [xmin,ymin,xmax,ymax] to frame - wins over fit_layer; in `crs`' },
        xmin: { type: 'number' },
        ymin: { type: 'number' },
        xmax: { type: 'number' },
        ymax: { type: 'number' },
        crs: { type: 'string', description: 'extent CRS (default: project)' },
        layers: { type: 'array', items: { type: 'string' } },
        layer: { type: 'string', description: 'legend_edit text: the legend row to rename' },
        text: { type: 'string' },
        size: { type: 'number' },
        bold: { type: 'boolean' },
        color: { type: 'string' },
        outline_color: { type: 'string' },
        outline_width: { type: 'number' },
        title: { type: 'string' },
        op: { type: 'string', enum: ['style', 'columns', 'text', 'remove', 'title'] },
        columns: { type: 'integer' },
        align: { type: 'string', enum: ['left', 'right', 'top', 'bottom', 'center_h', 'center_v', 'distribute_h', 'distribute_v'] },
        indexes: { type: 'array', items: { type: 'integer' }, description: 'from action=info' },
        segments: { type: 'number' },
        units_per_segment: { type: 'number', description: 'km per segment' },
        unit: { type: 'string' },
        family: { type: 'string' },
        format: { type: 'string', enum: ['png', 'pdf'], description: 'default png' },
        dpi: { type: 'integer', description: 'raster dpi (default 96)' },
        path: { type: 'string', description: 'optional output file (temp otherwise)' },
        inline: { type: 'boolean', description: 'also return the PNG inline (it then stays in every later request)' },
        limit: { type: 'integer', description: 'list: default 200, max 1000; check total/truncated' },
      },
      required: ['action'],
    },
    output: stringOutput,
    inlineImages: true,
    async execute(args, exec) { return call(LAYOUT_BODY[args?.action], args, exec, undefined, 'qgis_layout'); },
  });

  // ---------------- analysis
  registerTool({
    name: 'qgis_analysis',
    description: 'Processing. `list` needs nothing and reports providers with counts; `help` needs `algorithm` and shows enum options and defaults; `run` needs `algorithm` + `params`, defaults `output` to a temp file, and batches as `runs[]`. Minutes-long algorithms belong in submit_qgis_async.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'help', 'run', 'zonal_stats', 'reclassify'] },
        keyword: { type: 'string', description: 'list: substring of id or name' },
        provider: { type: 'string', description: 'list: native|grass|gdal|qgis|pdal' },
        limit: { type: 'integer', description: 'list: default 200, max 1000' },
        algorithm: { type: 'string' },
        params: { type: 'object', additionalProperties: true, description: 'see action=help' },
        raster: { type: 'string' },
        layer: { type: 'string', description: 'zonal_stats: vector layer that receives the stats' },
        band: { type: 'integer' },
        prefix: { type: 'string' },
        table: { type: 'array', items: { type: 'number' } },
        output: { type: 'string' },
        runs: { type: 'array', items: { type: 'object', additionalProperties: true }, description: 'run: [{algorithm,params}]' },
      },
      required: ['action'],
    },
    output: stringOutput,
    async execute(args, exec) { return call(ANALYSIS_BODY[args?.action], args, exec, undefined, 'qgis_analysis'); },
  });

  // ---------------- map (GUI-only canvas ops + offscreen render)
  registerTool({
    name: 'qgis_map',
    description: 'Map canvas. `render` needs nothing (1024x768) and returns `image_path`; `layer` frames one layer, inline:true also shows the image. `screenshot`/`set_extent`/`zoom_to_layer` drive the live window and stop with "needs a GUI session".',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['render', 'screenshot', 'set_extent', 'zoom_to_layer'] },
        width: { type: 'integer' },
        height: { type: 'integer' },
        target: { type: 'string', enum: ['canvas', 'mainwindow'] },
        extent: { type: 'array', items: { type: 'number' }, description: '[xmin,ymin,xmax,ymax] - same as the four numbers, in `crs`' },
        xmin: { type: 'number' }, ymin: { type: 'number' },
        xmax: { type: 'number' }, ymax: { type: 'number' },
        crs: { type: 'string' },
        crs_file: { type: 'string', description: 'WKT from .prj/.wkt' },
        layer: { type: 'string', description: 'frame this layer alone (otherwise every layer decides)' },
        inline: { type: 'boolean', description: 'also return the image inline (it then stays in every later request)' },
      },
      required: ['action'],
    },
    output: stringOutput,
    inlineImages: true,
    async execute(args, exec) {
      if (args?.action === 'screenshot') {
        const target = args?.target || 'canvas'
        const out = await runCmd('screenshot', { target }, exec?.signal)
        const p = typeof out === 'string' ? out : (out && (out.image_path || out.path)) || null
        return JSON.stringify({
          target,
          image_path: p,
          hint: 'image_path 是截取的 PNG；inline:true 时直接内联，否则用 read_image 查看',
        }, null, 2)
      }
      const a = args?.action;
      const gui = a === 'set_extent' || a === 'zoom_to_layer' || a === 'screenshot';
      return call(MAP_BODY[a], withExtent(args), exec, gui ? { gui: true } : undefined, 'qgis_map');
    },
  });

  // ---------------- plugin / diagnostics
  registerTool({
    name: 'qgis_plugin',
    description: 'Session control. `status` needs nothing; `log` reads the audit (op tail/error/slow, `limit`, `date`); `lock` shows or takes the write lease mutating tools take by themselves; `restart` kills a wedged process, and the next call starts a fresh one - the only recovery, and unsaved edits are lost.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['status', 'lock', 'log', 'restart'] },
        op: { type: 'string', description: 'lock: acquire|release|status; log: tail|error|slow',
          enum: ['acquire', 'release', 'status', 'tail', 'error', 'slow'] },
        limit: { type: 'integer', description: 'log: records (default 20, max 200)' },
        date: { type: 'string', description: 'log: YYYY-MM-DD (default newest; see dates)' },
      },
      required: ['action'],
    },
    output: stringOutput,
    async execute(args, exec) {
      const a = args?.action;
      if (a === 'status') return asText(await runCmd('status', {}, exec?.signal));
      if (a === 'log') {
        return asText(await runCmd('audit', { op: args?.op || 'tail', limit: args?.limit || 20, day: args?.date }, exec?.signal));
      }
      if (a === 'lock') {
        return asText(await runCmd('write_lock', { op: args?.op || 'status', owner: lockOwner(exec), ttl: 120 }, exec?.signal));
      }
      if (a === 'restart') {
        assertScope(activeScope(), 'qgis_plugin', 'restart', args);
        if (typeof restartInstance !== 'function') throw new Error('restart: this bundle build cannot stop the instance');
        return asText(restartInstance());
      }
      return asText(await runCmd('status', {}, exec?.signal));
    },
  });
}
