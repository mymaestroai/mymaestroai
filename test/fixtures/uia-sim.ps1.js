'use strict';
// A simulated Microsoft UI Automation tree for running the REAL PowerShell of lib/uia.js (uiaScript) on Linux with PowerShell 7 (see
// test/remote-computers-uia-run.test.js). Nothing here is part of the product.
//   simScript(scenario, { depth = 4, limit = 60, exact = true })  one complete PowerShell text: the C# simulator (Add-Type), the scenario's tree from a JSON
//                                                                  literal, the real script text (from the statement `$mmdepth = ...` on, i.e. without the
//                                                                  assembly loading, the DPI call and the user32 C#), and a line `SIMCOUNT <json>`.
//   simBatch([{ name, scenario, depth, limit, exact }])          the same for many scenarios in ONE text: the C# is compiled once; each scenario's output is
//                                                                  between `SIMBEGIN <name>` and `SIMEND <name>` lines (and `SELF ...` lines for the simulator's own checks).
// The simulated types have the .NET names the script uses (System.Windows.Automation.*, System.Windows.Point/Rect, System.Windows.Forms.Screen, the
// global MMIn, MMUia, MMRect). Walker semantics (condition C): GetFirstChild = the first descendant in document order reached by descending ONLY through
// elements that do not match C; GetNextSibling = the same over the following siblings, then (when they run out) the following siblings of the real parent
// unless the parent matches C or is the desktop root (null); GetParent = the nearest matching ancestor; Normalize = the element itself when it matches, else
// the nearest matching ancestor. Current reads live state; Cached is the snapshot taken when the element was returned with a CacheRequest (a property that
// was not asked for throws, as in Windows). FromPoint: the deepest element whose rectangle holds the point, among siblings the one with the higher z (later
// when equal); with the scenario field `hit` it answers like Chrome for points in web content (async: CachingAsyncHitTest with a latency and an estimate
// from the boxes that ignores z, or count: the first n answers at every new pixel are wrong), see the comment at FromPoint. Scenario fields hitCostMs (a
// latency per FromPoint call) and hitLog (counts 'fp:<name>' per true element's name and 'fpx:<x>,<y>' per pixel). Counters: fromPoint, pause, pauseMs, wrongAnswer, estimate.
// linkGrid(n): n links without overlap, 5 columns, on the page.
// Node fields (JSON): type, name, value, x, y, w, h (missing ones are the parent's), handle, className, framework, password, offscreen, focused, enabled, z,
// children, tag (a label for the checks) and the FAULTS nextSiblingThrows, nextSiblingNull, firstChildThrows, offscreenReads, handleThrows (counts) and
// childrenAfterMs (the children exist only that long after the first look at them), classThrows, nameThrows, typeThrows (counts of failing reads of that
// property), ridThrows (GetRuntimeId always throws). Scenario fields (beside fg and root): focusNull (the first n FocusedElement reads give null), focusFirst
// (the tag of the node the first FocusedElement read gives; later reads give the node with focused:true). MMIn.Key(vk, ext) is recorded and printed as
// `SIMKEYS 13:0,13:2`. An item of simBatch with `key: { keys, confirmed }` runs the real win.keyScript text (from `$mmkt = ''` on) instead of the uia script;
// splitOutput gives its `keys` (an array of 'vk:ext').
const uia = require('../../modules/remote-computers/lib/uia');
const win = require('../../modules/remote-computers/lib/windows');

const SIM_CS = String.raw`
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Text;
using System.Text.Json;
using System.Threading;

namespace System.Windows {
  public struct Point { public double X; public double Y; public Point(double x, double y) { X = x; Y = y; } }
  public struct Rect {
    public double X; public double Y; public double Width; public double Height;
    public Rect(double x, double y, double w, double h) { X = x; Y = y; Width = w; Height = h; }
    public bool IsEmpty { get { return Width < 0; } }
    public static Rect Empty { get { return new Rect(double.PositiveInfinity, double.PositiveInfinity, double.NegativeInfinity, double.NegativeInfinity); } }
  }
}
namespace System.Windows.Forms {
  public class SimBounds { public int X; public int Y; public int Width; public int Height; }
  public class Screen {
    public static Screen PrimaryScreen { get { return new Screen(); } }
    public SimBounds Bounds { get { SimBounds b = new SimBounds(); b.Width = 1920; b.Height = 1080; return b; } }
  }
}

public class MMNode {
  public int Id; public System.Windows.Automation.ControlType Type; public string Name = ""; public string Value; public string ClassName = ""; public string Framework = ""; public string Tag = "";
  public double X, Y, W, H; public int Handle, Z;
  public bool Password, Offscreen, Focused, Enabled = true;
  public MMNode Parent; public List<MMNode> Children = new List<MMNode>();
  public int NextThrows, NextNull, FirstThrows, OffReads, HandleThrows, ChildrenAfterMs, ClassThrows, NameThrows, TypeThrows;
  public bool RidThrows;
  Stopwatch sw; static List<MMNode> none = new List<MMNode>();
  public string ReadClass() {
    MMSim.Count("readClass");
    if (ClassThrows > 0) { ClassThrows--; MMSim.Count("injectedThrow"); throw new System.Windows.Automation.ElementNotAvailableException("simulated: the class name cannot be read"); }
    return ClassName;
  }
  public string ReadName() {
    if (NameThrows > 0) { NameThrows--; MMSim.Count("injectedThrow"); throw new System.Windows.Automation.ElementNotAvailableException("simulated: the name cannot be read"); }
    return Name;
  }
  public System.Windows.Automation.ControlType ReadType() {
    if (TypeThrows > 0) { TypeThrows--; MMSim.Count("injectedThrow"); throw new System.Windows.Automation.ElementNotAvailableException("simulated: the control type cannot be read"); }
    return Type;
  }
  public List<MMNode> Kids() {
    if (ChildrenAfterMs > 0) { if (sw == null) sw = Stopwatch.StartNew(); if (sw.ElapsedMilliseconds < ChildrenAfterMs) return none; }
    return Children;
  }
  public bool ReadOffscreen() { MMSim.Count("readOffscreen"); if (OffReads > 0) { OffReads--; return true; } return Offscreen; }
  public int ReadHandle() {
    MMSim.Count("readHandle");
    if (HandleThrows > 0) { HandleThrows--; MMSim.Count("injectedThrow"); throw new System.Windows.Automation.ElementNotAvailableException("simulated: the window handle cannot be read"); }
    return Handle;
  }
  public string BoxAs;   // node field boxAs: the box this element REPORTS is 'empty' or a 1 x 1 'corner', while the hit test still uses the real one
  public System.Windows.Rect GetRect() { if (BoxAs == "empty") return System.Windows.Rect.Empty; if (BoxAs == "corner") return new System.Windows.Rect(0, 0, 1, 1); return new System.Windows.Rect(X, Y, W, H); }
}

public static class MMSim {
  public static MMNode Root; public static MMNode Focus; public static int Fg; public static int NextId;
  public static int FocusNull; public static string FocusFirst; public static List<string> KeyLog = new List<string>();
  public class Arrival { public double At; public MMNode Node; public System.Windows.Rect Rect; }
  public static string HitMode, HitEstimate = "boxes", HitAs = "document"; public static int HitMs, HitWrong, HitCostMs; public static bool HitLog;
  public static Stopwatch HitClock = Stopwatch.StartNew(); public static List<Arrival> Pending = new List<Arrival>(); public static Arrival Last;
  public static bool HavePlace; public static double PlaceX, PlaceY; public static MMNode PrevReal, LastReal; public static int PlaceAsks;
  public static bool InWeb(MMNode n) { for (MMNode m = n; m != null; m = m.Parent) if (m.Type == System.Windows.Automation.ControlType.Document && m.Framework == "Chrome") return true; return false; }
  public static SortedDictionary<string, long> Counts = new SortedDictionary<string, long>();
  public static void Count(string k) { long v; Counts.TryGetValue(k, out v); Counts[k] = v + 1; }
  public static void Add(string k, long n) { long v; Counts.TryGetValue(k, out v); Counts[k] = v + n; }
  public static string CountsJson() {
    StringBuilder sb = new StringBuilder("{"); bool first = true;
    foreach (KeyValuePair<string, long> kv in Counts) { if (!first) sb.Append(","); first = false; sb.Append(JsonSerializer.Serialize(kv.Key)).Append(":").Append(kv.Value); }
    return sb.Append("}").ToString();
  }
  static string S(JsonElement e, string k, string d) { JsonElement v; if (e.TryGetProperty(k, out v) && v.ValueKind == JsonValueKind.String) return v.GetString(); return d; }
  static bool Has(JsonElement e, string k) { JsonElement v; return e.TryGetProperty(k, out v) && v.ValueKind != JsonValueKind.Null; }
  static double D(JsonElement e, string k, double d) { JsonElement v; if (e.TryGetProperty(k, out v) && v.ValueKind == JsonValueKind.Number) return v.GetDouble(); return d; }
  static bool B(JsonElement e, string k, bool d) { JsonElement v; if (e.TryGetProperty(k, out v)) { if (v.ValueKind == JsonValueKind.True) return true; if (v.ValueKind == JsonValueKind.False) return false; } return d; }
  static MMNode Build(JsonElement e, MMNode parent) {
    MMNode n = new MMNode(); n.Id = ++NextId; n.Parent = parent;
    n.Type = System.Windows.Automation.ControlType.ByName(S(e, "type", "Pane"));
    n.Name = S(e, "name", ""); n.ClassName = S(e, "className", ""); n.Framework = S(e, "framework", ""); n.Tag = S(e, "tag", "");
    n.Value = Has(e, "value") ? S(e, "value", "") : null;
    string t = n.Type.ProgrammaticName;
    if (n.Value == null && (t == "ControlType.Edit" || t == "ControlType.Document" || t == "ControlType.ComboBox")) n.Value = "";
    n.X = D(e, "x", parent == null ? 0 : parent.X); n.Y = D(e, "y", parent == null ? 0 : parent.Y);
    n.W = D(e, "w", parent == null ? 0 : parent.W); n.H = D(e, "h", parent == null ? 0 : parent.H);
    n.Handle = (int)D(e, "handle", 0); n.Z = (int)D(e, "z", 0);
    n.Password = B(e, "password", false); n.Offscreen = B(e, "offscreen", false); n.Focused = B(e, "focused", false); n.Enabled = B(e, "enabled", true);
    n.NextThrows = (int)D(e, "nextSiblingThrows", 0); n.NextNull = (int)D(e, "nextSiblingNull", 0); n.FirstThrows = (int)D(e, "firstChildThrows", 0);
    n.OffReads = (int)D(e, "offscreenReads", 0); n.HandleThrows = (int)D(e, "handleThrows", 0); n.ChildrenAfterMs = (int)D(e, "childrenAfterMs", 0);
    n.ClassThrows = (int)D(e, "classThrows", 0); n.NameThrows = (int)D(e, "nameThrows", 0); n.TypeThrows = (int)D(e, "typeThrows", 0); n.RidThrows = B(e, "ridThrows", false); n.BoxAs = S(e, "boxAs", null);
    if (n.Focused && Focus == null) Focus = n;
    JsonElement kids;
    if (e.TryGetProperty("children", out kids) && kids.ValueKind == JsonValueKind.Array) foreach (JsonElement k in kids.EnumerateArray()) n.Children.Add(Build(k, n));
    return n;
  }
  // The scenario: { "fg": <handle of the window in front>, "root": <the desktop element with its tree> }
  public static void Load(string json) {
    Counts.Clear(); NextId = 0; Focus = null; KeyLog.Clear();
    HitMode = null; HitEstimate = "boxes"; HitAs = "document"; HitMs = 0; HitWrong = 0; HitCostMs = 0; HitLog = false; Pending.Clear(); Last = null; HavePlace = false; PrevReal = null; LastReal = null; PlaceAsks = 0; HitClock.Restart();
    using (JsonDocument d = JsonDocument.Parse(json)) {
      JsonElement h;
      if (d.RootElement.TryGetProperty("hit", out h) && h.ValueKind == JsonValueKind.Object) { HitMode = S(h, "mode", null); HitMs = (int)D(h, "ms", 0); HitEstimate = S(h, "estimate", "boxes"); HitWrong = (int)D(h, "wrong", 0); HitAs = S(h, "as", "document"); }
      HitCostMs = (int)D(d.RootElement, "hitCostMs", 0); HitLog = B(d.RootElement, "hitLog", false);
      Fg = (int)D(d.RootElement, "fg", 0); FocusNull = (int)D(d.RootElement, "focusNull", 0); FocusFirst = S(d.RootElement, "focusFirst", null);
      Root = Build(d.RootElement.GetProperty("root"), null);
    }
  }
  static MMNode FindBy(MMNode n, Func<MMNode, bool> f) { if (f(n)) return n; foreach (MMNode k in n.Children) { MMNode r = FindBy(k, f); if (r != null) return r; } return null; }
  public static MMNode ByHandle(int h) { return h == 0 ? null : FindBy(Root, delegate(MMNode n) { return n.Handle == h; }); }
  public static System.Windows.Automation.AutomationElement ByTag(string tag) { MMNode n = FindBy(Root, delegate(MMNode x) { return x.Tag == tag; }); return n == null ? null : new System.Windows.Automation.AutomationElement(n, null); }
}

public class MMIn {
  public static IntPtr GetAncestor(IntPtr h, uint flags) {
    MMSim.Count("getAncestor"); MMNode n = MMSim.ByHandle((int)h.ToInt64()); if (n == null) return IntPtr.Zero;
    while (n.Parent != null && n.Parent != MMSim.Root) n = n.Parent;
    return new IntPtr(n.Handle);
  }
  public static void Pause(int ms) { MMSim.Count("pause"); MMSim.Add("pauseMs", ms); Thread.Sleep(ms); }
  public static void Aware() { }
  public static void Key(int vk, int ext) { MMSim.Count("key"); MMSim.KeyLog.Add(vk + ":" + ext); }
}
[System.Runtime.InteropServices.StructLayout(System.Runtime.InteropServices.LayoutKind.Sequential)] public struct MMRect { public int L; public int T; public int R; public int B; }
public class MMUia {
  public static IntPtr GetForegroundWindow() { MMSim.Count("getForegroundWindow"); return new IntPtr(MMSim.Fg); }
  public static IntPtr FindWindow(string cls, string title) { return IntPtr.Zero; }
  public static IntPtr GetTopWindow(IntPtr h) { return IntPtr.Zero; }
  public static IntPtr GetWindow(IntPtr h, uint cmd) { return IntPtr.Zero; }
  public static bool IsWindowVisible(IntPtr h) { return true; }
  public static bool IsIconic(IntPtr h) { return false; }
  public static int GetWindowLong(IntPtr h, int i) { return 0; }
  public static bool GetWindowRect(IntPtr h, out MMRect r) { r = new MMRect(); return false; }
}

namespace System.Windows.Automation {
  public class ElementNotAvailableException : Exception { public ElementNotAvailableException(string m) : base(m) { } }
  public class AutomationProperty { public string ProgrammaticName; internal AutomationProperty(string n) { ProgrammaticName = n; } }
  public class AutomationPattern { public string ProgrammaticName; internal AutomationPattern(string n) { ProgrammaticName = n; } }
  public enum TreeScope { Element = 1, Children = 2, Descendants = 4, Subtree = 7, Parent = 8, Ancestors = 16 }

  public class ControlType {
    static Dictionary<string, ControlType> all = new Dictionary<string, ControlType>();
    public string ProgrammaticName;
    internal ControlType(string n) { ProgrammaticName = "ControlType." + n; all[n] = this; }
    internal static ControlType ByName(string n) { ControlType t; if (!all.TryGetValue(n, out t)) throw new ArgumentException("unknown control type " + n); return t; }
    public static readonly ControlType Document = new ControlType("Document");
    public static readonly ControlType Edit = new ControlType("Edit");
    public static readonly ControlType ComboBox = new ControlType("ComboBox");
    public static readonly ControlType Spinner = new ControlType("Spinner");
    public static readonly ControlType Button = new ControlType("Button");
    public static readonly ControlType SplitButton = new ControlType("SplitButton");
    public static readonly ControlType Hyperlink = new ControlType("Hyperlink");
    public static readonly ControlType CheckBox = new ControlType("CheckBox");
    public static readonly ControlType RadioButton = new ControlType("RadioButton");
    public static readonly ControlType MenuItem = new ControlType("MenuItem");
    public static readonly ControlType TabItem = new ControlType("TabItem");
    public static readonly ControlType ListItem = new ControlType("ListItem");
    public static readonly ControlType TreeItem = new ControlType("TreeItem");
    public static readonly ControlType Slider = new ControlType("Slider");
    public static readonly ControlType Custom = new ControlType("Custom");
    public static readonly ControlType Pane = new ControlType("Pane");
    public static readonly ControlType Group = new ControlType("Group");
    public static readonly ControlType Text = new ControlType("Text");
    public static readonly ControlType Image = new ControlType("Image");
    public static readonly ControlType Window = new ControlType("Window");
    public static readonly ControlType List = new ControlType("List");
  }

  public abstract class Condition {
    public static readonly Condition TrueCondition = new TrueC();
    internal abstract bool Eval(MMNode n);
  }
  class TrueC : Condition { internal override bool Eval(MMNode n) { return true; } }
  public class NotCondition : Condition {
    Condition c; public NotCondition(Condition c) { if (c == null) throw new ArgumentNullException("condition"); this.c = c; }
    internal override bool Eval(MMNode n) { return !c.Eval(n); }
  }
  public class AndCondition : Condition {
    Condition[] cs; public AndCondition(params Condition[] cs) { this.cs = cs; }
    internal override bool Eval(MMNode n) { foreach (Condition c in cs) if (!c.Eval(n)) return false; return true; }
  }
  public class OrCondition : Condition {
    Condition[] cs; public OrCondition(params Condition[] cs) { this.cs = cs; }
    internal override bool Eval(MMNode n) { foreach (Condition c in cs) if (c.Eval(n)) return true; return false; }
  }
  public class PropertyCondition : Condition {
    AutomationProperty p; object v;
    public PropertyCondition(AutomationProperty p, object v) { if (p == null) throw new ArgumentNullException("property"); this.p = p; this.v = v; }
    internal override bool Eval(MMNode n) {
      switch (p.ProgrammaticName) {
        case "Name": return string.Equals(n.Name ?? "", Convert.ToString(v) ?? "", StringComparison.Ordinal);
        case "ControlType": return object.ReferenceEquals(n.Type, v);
        case "BoundingRectangle": return false;
        case "IsEnabled": return n.Enabled == Convert.ToBoolean(v);
        case "HasKeyboardFocus": return n.Focused == Convert.ToBoolean(v);
        case "IsPassword": return n.Password == Convert.ToBoolean(v);
        case "IsOffscreen": return n.ReadOffscreen() == Convert.ToBoolean(v);
        case "NativeWindowHandle": return n.ReadHandle() == Convert.ToInt32(v);
        case "FrameworkId": return string.Equals(n.Framework ?? "", Convert.ToString(v) ?? "", StringComparison.Ordinal);
        case "ClassName": return string.Equals(n.ClassName ?? "", Convert.ToString(v) ?? "", StringComparison.Ordinal);
      }
      return false;
    }
  }

  public class CacheRequest {
    internal List<AutomationProperty> Props = new List<AutomationProperty>();
    public Condition TreeFilter { get; set; }
    public void Add(AutomationProperty p) { Props.Add(p); }
    public void Add(AutomationPattern p) { }
  }
  public class Snap {
    internal HashSet<string> Has = new HashSet<string>();
    internal string Name; internal ControlType Type; internal Rect Rect; internal bool Enabled, Focus, Password, Offscreen; internal int Handle; internal string Framework, ClassName;
    internal static Snap Make(MMNode n, CacheRequest r) {
      MMSim.Count("snapshot"); Snap s = new Snap();
      foreach (AutomationProperty p in r.Props) {
        string k = p.ProgrammaticName; s.Has.Add(k);
        switch (k) {
          case "Name": s.Name = n.Name; break; case "ControlType": s.Type = n.Type; break; case "BoundingRectangle": s.Rect = n.GetRect(); break;
          case "IsEnabled": s.Enabled = n.Enabled; break; case "HasKeyboardFocus": s.Focus = n.Focused; break; case "IsPassword": s.Password = n.Password; break;
          case "IsOffscreen": s.Offscreen = n.Offscreen; break; case "NativeWindowHandle": s.Handle = n.Handle; break;
          case "FrameworkId": s.Framework = n.Framework; break; case "ClassName": s.ClassName = n.ClassName; break;
        }
      }
      return s;
    }
  }
  public class AutomationElementInformation {
    MMNode n; Snap s;
    internal AutomationElementInformation(MMNode n, Snap s) { this.n = n; this.s = s; }
    void Need(string p) { if (!s.Has.Contains(p)) throw new InvalidOperationException("The property " + p + " was not requested in the cache"); }
    public string Name { get { if (s != null) { Need("Name"); return s.Name; } return n.ReadName(); } }
    public ControlType ControlType { get { if (s != null) { Need("ControlType"); return s.Type; } return n.ReadType(); } }
    public Rect BoundingRectangle { get { if (s != null) { Need("BoundingRectangle"); return s.Rect; } return n.GetRect(); } }
    public bool IsEnabled { get { if (s != null) { Need("IsEnabled"); return s.Enabled; } return n.Enabled; } }
    public bool HasKeyboardFocus { get { if (s != null) { Need("HasKeyboardFocus"); return s.Focus; } return n.Focused; } }
    public bool IsPassword { get { if (s != null) { Need("IsPassword"); return s.Password; } return n.Password; } }
    public bool IsOffscreen { get { if (s != null) { Need("IsOffscreen"); return s.Offscreen; } return n.ReadOffscreen(); } }
    public int NativeWindowHandle { get { if (s != null) { Need("NativeWindowHandle"); return s.Handle; } return n.ReadHandle(); } }
    public string FrameworkId { get { if (s != null) { Need("FrameworkId"); return s.Framework; } return n.Framework; } }
    public string ClassName { get { if (s != null) { Need("ClassName"); return s.ClassName; } return n.ReadClass(); } }
  }

  public class ValuePatternInformation { public string Value; public bool IsReadOnly; }
  public class ValuePattern {
    public static readonly AutomationPattern Pattern = new AutomationPattern("ValuePatternIdentifiers.Pattern");
    MMNode n; internal ValuePattern(MMNode n) { this.n = n; }
    public ValuePatternInformation Current { get { ValuePatternInformation i = new ValuePatternInformation(); i.Value = n.Value ?? ""; return i; } }
  }
  public class TextPattern { public static readonly AutomationPattern Pattern = new AutomationPattern("TextPatternIdentifiers.Pattern"); }
  public class AutomationElementCollection : List<AutomationElement> { }

  public class AutomationElement {
    internal MMNode N; internal Snap S;
    public AutomationElement(MMNode n, Snap s) { N = n; S = s; }
    public static readonly AutomationProperty NameProperty = new AutomationProperty("Name");
    public static readonly AutomationProperty ControlTypeProperty = new AutomationProperty("ControlType");
    public static readonly AutomationProperty BoundingRectangleProperty = new AutomationProperty("BoundingRectangle");
    public static readonly AutomationProperty IsEnabledProperty = new AutomationProperty("IsEnabled");
    public static readonly AutomationProperty HasKeyboardFocusProperty = new AutomationProperty("HasKeyboardFocus");
    public static readonly AutomationProperty IsPasswordProperty = new AutomationProperty("IsPassword");
    public static readonly AutomationProperty IsOffscreenProperty = new AutomationProperty("IsOffscreen");
    public static readonly AutomationProperty NativeWindowHandleProperty = new AutomationProperty("NativeWindowHandle");
    public static readonly AutomationProperty FrameworkIdProperty = new AutomationProperty("FrameworkId");
    public static readonly AutomationProperty ClassNameProperty = new AutomationProperty("ClassName");
    public static AutomationElement RootElement { get { MMSim.Count("rootElement"); return new AutomationElement(MMSim.Root, null); } }
    public static AutomationElement FocusedElement { get {
      MMSim.Count("focusedElement");
      if (MMSim.FocusNull > 0) { MMSim.FocusNull--; return null; }
      if (MMSim.FocusFirst != null) { string t = MMSim.FocusFirst; MMSim.FocusFirst = null; AutomationElement f = MMSim.ByTag(t); if (f != null) return f; }
      if (MMSim.Focus == null) throw new ElementNotAvailableException("no focus"); return new AutomationElement(MMSim.Focus, null); } }
    public static AutomationElement FromHandle(IntPtr h) {
      MMSim.Count("fromHandle"); MMNode n = MMSim.ByHandle((int)h.ToInt64());
      if (n == null) throw new ElementNotAvailableException("no window with that handle"); return new AutomationElement(n, null);
    }
    static bool Contains(MMNode c, Point p) { return !c.Offscreen && c.W > 0 && c.H > 0 && p.X >= c.X && p.X < c.X + c.W && p.Y >= c.Y && p.Y < c.Y + c.H; }
    static bool RectHas(Rect r, Point p) { return p.X >= r.X && p.X < r.X + r.Width && p.Y >= r.Y && p.Y < r.Y + r.Height; }
    // the true answer: the deepest element whose box holds the point, among siblings the higher z (later when equal)
    static MMNode RealAt(Point p) {
      MMNode cur = MMSim.Root;
      while (true) {
        MMNode best = null;
        foreach (MMNode c in cur.Kids()) if (Contains(c, p) && (best == null || c.Z >= best.Z)) best = c;
        if (best == null) break; cur = best;
      }
      return cur;
    }
    // Chrome's estimate from the boxes of its accessibility tree, ignoring stacking: the deepest element by box, the FIRST sibling in tree order wins
    static MMNode BoxesAt(Point p) {
      MMNode cur = MMSim.Root;
      while (true) {
        MMNode best = null;
        foreach (MMNode c in cur.Kids()) if (Contains(c, p)) { best = c; break; }
        if (best == null) break; cur = best;
      }
      return cur;
    }
    static MMNode DocOf(MMNode a, MMNode b) {
      for (MMNode m = a; m != null; m = m.Parent) if (m.Type == ControlType.Document && m.Framework == "Chrome") return m;
      for (MMNode m = b; m != null; m = m.Parent) if (m.Type == ControlType.Document && m.Framework == "Chrome") return m;
      return null;
    }
    // Scenario field hit (only for a point in web content: the true answer or the estimate lies inside a Chrome Document; other content answers directly):
    //   { mode: 'async', ms, estimate: 'boxes'|'document'|'previous' }  Chrome's CachingAsyncHitTest: every call starts the true hit test, whose result arrives ms later
    //       and is then kept as 'last' (element + box; a newer arrival replaces it); the call answers at once: last.element when last's box holds the point, else the estimate
    //   { mode: 'count', wrong, as: 'document'|'previous' }  at every new pixel (different from the last one asked) the first 'wrong' answers are wrong, then right
    // Scenario field hitCostMs: every FromPoint call lasts that long; hitLog: also count the calls per true element's name ('fp:<name>').
    public static AutomationElement FromPoint(Point p) {
      MMSim.Count("fromPoint");
      MMNode real = RealAt(p), ans = real;
      string mode = MMSim.HitMode;
      if (MMSim.HitLog) { if (!string.IsNullOrEmpty(real.Name)) MMSim.Count("fp:" + real.Name); MMSim.Count("fpx:" + (int)p.X + "," + (int)p.Y); }
      bool newPlace = !MMSim.HavePlace || MMSim.PlaceX != p.X || MMSim.PlaceY != p.Y;
      if (newPlace) { MMSim.PrevReal = MMSim.LastReal; MMSim.PlaceAsks = 0; }
      MMSim.HavePlace = true; MMSim.PlaceX = p.X; MMSim.PlaceY = p.Y; MMSim.LastReal = real;
      int asked = MMSim.PlaceAsks++;
      if (mode != null) {
        MMNode est = BoxesAt(p), doc = DocOf(real, est);
        bool web = MMSim.InWeb(real) || MMSim.InWeb(est);
        if (web && mode == "count") {
          if (asked < MMSim.HitWrong) { MMNode w = MMSim.HitAs == "previous" ? MMSim.PrevReal : doc; ans = w ?? doc ?? real; MMSim.Count("wrongAnswer"); }
        } else if (web && mode == "async") {
          double now = MMSim.HitClock.Elapsed.TotalMilliseconds;
          while (MMSim.Pending.Count > 0 && MMSim.Pending[0].At <= now) { MMSim.Last = MMSim.Pending[0]; MMSim.Pending.RemoveAt(0); }
          MMSim.Pending.Add(new MMSim.Arrival { At = now + MMSim.HitMs, Node = real, Rect = real.GetRect() });
          if (MMSim.Last != null && RectHas(MMSim.Last.Rect, p)) ans = MMSim.Last.Node;
          else {
            if (MMSim.HitEstimate == "document") ans = doc ?? est;
            else if (MMSim.HitEstimate == "previous") ans = MMSim.Last != null ? MMSim.Last.Node : (doc ?? est);
            else ans = est;
            MMSim.Count("estimate");
          }
          if (ans != real) MMSim.Count("wrongAnswer");
        }
      }
      if (MMSim.HitCostMs > 0) Thread.Sleep(MMSim.HitCostMs);
      return new AutomationElement(ans, null);
    }
    public AutomationElementInformation Current { get { MMSim.Count("current"); return new AutomationElementInformation(N, null); } }
    public AutomationElementInformation Cached { get { MMSim.Count("cached"); if (S == null) throw new InvalidOperationException("The element was not retrieved with a cache request"); return new AutomationElementInformation(N, S); } }
    public int[] GetRuntimeId() { MMSim.Count("getRuntimeId"); if (N.RidThrows) { MMSim.Count("injectedThrow"); throw new ElementNotAvailableException("simulated: the runtime id cannot be read"); } return new int[] { 42, N.Id }; }
    public AutomationElement GetUpdatedCache(CacheRequest r) { MMSim.Count("getUpdatedCache"); return new AutomationElement(N, Snap.Make(N, r)); }
    public bool TryGetCurrentPattern(AutomationPattern p, out object o) {
      MMSim.Count("tryPattern"); o = null;
      if (object.ReferenceEquals(p, ValuePattern.Pattern) && N.Value != null) { o = new ValuePattern(N); return true; }
      return false;
    }
    static void Collect(MMNode n, Condition c, bool deep, AutomationElementCollection into) {
      foreach (MMNode k in n.Kids()) { if (c.Eval(k)) into.Add(new AutomationElement(k, null)); if (deep) Collect(k, c, true, into); }
    }
    public AutomationElementCollection FindAll(TreeScope scope, Condition c) {
      MMSim.Count("findAll"); AutomationElementCollection r = new AutomationElementCollection();
      if (((int)scope & 1) != 0 && c.Eval(N)) r.Add(this);
      if (((int)scope & 2) != 0 || ((int)scope & 4) != 0) Collect(N, c, ((int)scope & 4) != 0, r);
      return r;
    }
  }

  public static class Automation {
    public static readonly Condition RawViewCondition = Condition.TrueCondition;
    public static readonly Condition ControlViewCondition = Condition.TrueCondition;
    public static bool Compare(AutomationElement a, AutomationElement b) {
      MMSim.Count("compare"); if (a == null) throw new ArgumentNullException("el1"); if (b == null) throw new ArgumentNullException("el2");
      return Compare(a.GetRuntimeId(), b.GetRuntimeId());
    }
    public static bool Compare(int[] a, int[] b) {
      if (a == null || b == null || a.Length != b.Length) return false;
      for (int i = 0; i < a.Length; i++) if (a[i] != b[i]) return false;
      return true;
    }
  }

  public class TreeWalker {
    Condition c;
    public TreeWalker(Condition cond) { if (cond == null) throw new ArgumentNullException("condition"); c = cond; }
    public static readonly TreeWalker ControlViewWalker = new TreeWalker(Condition.TrueCondition);
    public static readonly TreeWalker RawViewWalker = new TreeWalker(Condition.TrueCondition);
    public Condition Condition { get { return c; } }
    MMNode Descend(MMNode n) {
      if (c.Eval(n)) return n;
      foreach (MMNode k in n.Kids()) { MMNode r = Descend(k); if (r != null) return r; }
      return null;
    }
    static AutomationElement Wrap(MMNode n, CacheRequest r) { if (n == null) return null; return new AutomationElement(n, r == null ? null : Snap.Make(n, r)); }
    static void Need(AutomationElement e) { if (e == null) throw new ArgumentNullException("element"); }
    AutomationElement First(AutomationElement e, CacheRequest r) {
      MMSim.Count("firstChild"); Need(e); MMNode n = e.N;
      if (n.FirstThrows > 0) { n.FirstThrows--; MMSim.Count("injectedThrow"); throw new ElementNotAvailableException("simulated: GetFirstChild failed"); }
      foreach (MMNode k in n.Kids()) { MMNode f = Descend(k); if (f != null) return Wrap(f, r); }
      return null;
    }
    AutomationElement Next(AutomationElement e, CacheRequest r) {
      MMSim.Count("nextSibling"); Need(e); MMNode cur = e.N;
      if (cur.NextThrows > 0) { cur.NextThrows--; MMSim.Count("injectedThrow"); throw new ElementNotAvailableException("simulated: GetNextSibling failed"); }
      if (cur.NextNull > 0) { cur.NextNull--; MMSim.Count("injectedNull"); return null; }
      while (true) {
        MMNode p = cur.Parent; if (p == null) return null;
        List<MMNode> sib = p.Kids(); int i = sib.IndexOf(cur); if (i < 0) { sib = p.Children; i = sib.IndexOf(cur); }
        for (int j = i + 1; j < sib.Count; j++) { MMNode f = Descend(sib[j]); if (f != null) return Wrap(f, r); }
        if (p == MMSim.Root || c.Eval(p)) return null;
        cur = p;
      }
    }
    MMNode Up(MMNode n) { for (MMNode p = n.Parent; p != null; p = p.Parent) if (c.Eval(p)) return p; return null; }
    public AutomationElement GetFirstChild(AutomationElement e) { return First(e, null); }
    public AutomationElement GetFirstChild(AutomationElement e, CacheRequest r) { return First(e, r); }
    public AutomationElement GetNextSibling(AutomationElement e) { return Next(e, null); }
    public AutomationElement GetNextSibling(AutomationElement e, CacheRequest r) { return Next(e, r); }
    public AutomationElement GetParent(AutomationElement e) { MMSim.Count("getParent"); Need(e); return Wrap(Up(e.N), null); }
    public AutomationElement GetParent(AutomationElement e, CacheRequest r) { MMSim.Count("getParent"); Need(e); return Wrap(Up(e.N), r); }
    public AutomationElement Normalize(AutomationElement e) { MMSim.Count("normalize"); Need(e); return Wrap(c.Eval(e.N) ? e.N : Up(e.N), null); }
    public AutomationElement Normalize(AutomationElement e, CacheRequest r) { MMSim.Count("normalize"); Need(e); return Wrap(c.Eval(e.N) ? e.N : Up(e.N), r); }
  }
}
`;

// The simulator's own checks of the walker semantics, run on the base browser tree (SELF section): `SELF ok <name>` or `SELF FAIL <name>`.
const SELF_CHECKS = String.raw`
$ErrorActionPreference = 'Stop'
$ae = [System.Windows.Automation.AutomationElement]; $cty = [System.Windows.Automation.ControlType]; $au = [System.Windows.Automation.Automation]
$self = { param($name, $ok) if ($ok) { Write-Output ('SELF ok ' + $name) } else { Write-Output ('SELF FAIL ' + $name) } }
$cond = New-Object System.Windows.Automation.OrCondition(,[System.Windows.Automation.Condition[]]@((New-Object System.Windows.Automation.PropertyCondition($ae::NativeWindowHandleProperty, 500)), (New-Object System.Windows.Automation.AndCondition(,[System.Windows.Automation.Condition[]]@((New-Object System.Windows.Automation.PropertyCondition($ae::ControlTypeProperty, $cty::Document)), (New-Object System.Windows.Automation.PropertyCondition($ae::FrameworkIdProperty, 'Chrome')))))))
$w = New-Object System.Windows.Automation.TreeWalker($cond)
$win = [MMSim]::ByTag('window'); $ed = [MMSim]::ByTag('emptyDoc'); $rd = [MMSim]::ByTag('realDoc'); $grp = [MMSim]::ByTag('deepGroup'); $go = [MMSim]::ByTag('go')
& $self 'first child of the window is the empty document' ($au::Compare($w.GetFirstChild($win), $ed))
& $self 'next sibling of the empty document climbs to the real document' ($au::Compare($w.GetNextSibling($ed), $rd))
& $self 'next sibling of the real document is null (the window matches)' ($w.GetNextSibling($rd) -eq $null)
& $self 'parent of the real document is the window' ($au::Compare($w.GetParent($rd), $win))
& $self 'normalize of a group in the real document is the real document' ($au::Compare($w.Normalize($grp), $rd))
& $self 'normalize of the real document is itself' ($au::Compare($w.Normalize($rd), $rd))
& $self 'point in the page hits the real document branch (higher z)' ($au::Compare($w.Normalize($ae::FromPoint((New-Object System.Windows.Point(800, 466)))), $rd))
& $self 'point on a button hits the button' ($au::Compare($ae::FromPoint((New-Object System.Windows.Point(650, 165))), $go))
& $self 'runtime ids differ' (($ed.GetRuntimeId() -join '.') -ne ($rd.GetRuntimeId() -join '.'))
# (PowerShell itself swallows an exception of a property getter and gives $null, so the getters are called as methods here)
$cached = $true; try { $x = $ed.get_Cached(); $cached = $false } catch { }
& $self 'Cached throws without a cache request' $cached
& $self 'PowerShell reads a throwing property as null (as in the real script)' ($ed.Cached -eq $null)
$cr = New-Object System.Windows.Automation.CacheRequest; [void]$cr.Add($ae::NameProperty)
$sn = $rd.GetUpdatedCache($cr)
& $self 'Cached has the requested property' ($sn.Cached.Name -eq 'Woodworking - Wikipedia')
$nc = $true; try { $x = $sn.Cached.get_IsOffscreen(); $nc = $false } catch { }
& $self 'Cached throws for a property not requested' $nc
$tc = $w.GetFirstChild($win, $cr)
& $self 'a walker call with a cache request gives a cached element' ($tc.Cached.Name -eq '')
`;

// ---- the scenario trees --------------------------------------------------------------------------------------------------------------------------------

const PAGE = { x: 0, y: 72, w: 1600, h: 788 };
const WINDOW_TITLE = 'Woodworking - Wikipedia - Google Chrome';
const DOC_NAME = 'Woodworking - Wikipedia';
const DOC_URL = 'https://example.org/wiki';

const pane = (children, props = {}) => ({ type: 'Pane', name: '', ...props, children });
const nest = (kids, n, type = 'Group', tagLast) => { let k = kids; for (let i = 0; i < n; i++) k = [{ type, name: '', ...(i === 0 && tagLast ? { tag: tagLast } : {}), children: k }]; return k; };

// The controls of a page: 'full' (the usual), 'list' (the list only), 'text' (text only), 'links' (the field, the button and `links` links), or a ready array.
function pageControls(kind = 'full', links = 60) {
  const list = { type: 'List', name: 'Pages', x: 200, y: 260, w: 400, h: 120, children: [
    { type: 'ListItem', name: 'History', x: 200, y: 270, w: 400, h: 30, tag: 'liHistory', children: [{ type: 'Hyperlink', name: 'History', x: 200, y: 270, w: 400, h: 30 }] },
    { type: 'ListItem', name: 'Tools and more', x: 200, y: 310, w: 400, h: 30, children: [{ type: 'Hyperlink', name: 'Tools', x: 200, y: 310, w: 100, h: 30 }] },
    { type: 'ListItem', name: 'Plain item', x: 200, y: 350, w: 400, h: 30 },
  ] };
  const search = { type: 'Edit', name: 'Search', value: 'oak', x: 200, y: 150, w: 400, h: 30 };
  const go = { type: 'Button', name: 'Go', x: 620, y: 150, w: 60, h: 30, tag: 'go' };
  if (Array.isArray(kind)) return kind;
  if (kind === 'list') return [list];
  if (kind === 'text') return [{ type: 'Text', name: 'Only some words here', x: 200, y: 150, w: 300, h: 20 }];
  if (kind === 'links') {
    const out = [search, go];
    for (let i = 0; i < links; i++) out.push({ type: 'Hyperlink', name: `Link ${i + 1}`, x: 100 + (i % 3) * 500, y: 400 + Math.floor(i / 3) * 22, w: 300, h: 18 });
    return out;
  }
  return [search, go, { type: 'Edit', name: 'Password', value: 'do-not-show', password: true, x: 200, y: 200, w: 400, h: 30 }, list];
}

// n links 'Link 1'.. in 5 columns of 240 x 18 with 22 px pitch (20 rows fit the page), no overlap with the field, the button, the password field and the list.
function linkGrid(n) {
  const out = [];
  for (let i = 0; i < n; i++) out.push({ type: 'Hyperlink', name: `Link ${i + 1}`, x: 60 + (i % 5) * 300, y: 400 + Math.floor(i / 5) * 22, w: 240, h: 18 });
  return out;
}

// A web Document with `groups` nameless Groups between it and its controls.
function docNode({ name = DOC_NAME, value = DOC_URL, rect = PAGE, controls = pageControls(), groups = 10, tag = 'realDoc', ...extra } = {}) {
  return { type: 'Document', name, value, framework: 'Chrome', ...rect, tag, ...extra, children: nest(controls, groups, 'Group', 'deepGroup') };
}

// The browser window: frame Pane > [toolbar Pane > (address bar, buttons)], [Pane > Pane > Pane > the empty Document], [Pane > Pane (handle 501) > Pane > the real
// Document]. The two documents are in separate branches of nameless panes; the real branch is on top (z 2). The documents are at depth 5 from the window.
// o.real: false (no real Document), or an object of docNode options; o.empty: extra fields of the empty Document; o.window, o.legacy: extra fields.
function browserWindow(o = {}) {
  const emptyDoc = { type: 'Document', name: '', value: '', framework: 'Chrome', ...PAGE, tag: 'emptyDoc', ...(o.empty || {}), children: [] };
  const realDocs = o.real === false ? [] : (Array.isArray(o.real) ? o.real : [docNode(o.real || {})]);
  const branchE = pane([pane([pane([emptyDoc], PAGE)], PAGE)], { ...PAGE, z: 1, tag: 'branchE' });
  const branchR = pane([pane([pane(realDocs, PAGE)], { ...PAGE, type: 'Pane', name: 'Chrome Legacy Window', className: 'Chrome_RenderWidgetHostHWND', framework: 'Win32', handle: 501, tag: 'legacy', ...(o.legacy || {}) })], { ...PAGE, z: 2, tag: 'branchR' });
  const toolbar = pane([
    { type: 'Edit', name: 'Address and search bar', value: DOC_URL, x: 100, y: 20, w: 1000, h: 32 },
    { type: 'Button', name: 'Back', x: 10, y: 20, w: 30, h: 32 },
    { type: 'Button', name: 'Reload', x: 50, y: 20, w: 30, h: 32 },
    { type: 'Button', name: 'Minimize', x: 1480, y: 0, w: 40, h: 30 },
  ], { x: 0, y: 0, w: 1600, h: 72, tag: 'toolbar' });
  return { type: 'Window', name: WINDOW_TITLE, className: 'Chrome_WidgetWin_1', framework: 'Win32', handle: 500, x: 0, y: 0, w: 1600, h: 860, tag: 'window', ...(o.window || {}),
    children: [pane([toolbar, branchE, branchR], { x: 0, y: 0, w: 1600, h: 860, tag: 'frame' })] };
}

const desktop = (windows) => ({ type: 'Pane', name: 'Desktop', className: '#32769', framework: 'Win32', x: 0, y: 0, w: 1920, h: 1080, children: windows });
const scenario = (windows, fg = 500) => ({ fg, root: desktop(windows) });

// Find the first node with the tag (to change it after the tree is built).
function find(node, tag) {
  if (node.tag === tag) return node;
  for (const c of node.children || []) { const r = find(c, tag); if (r) return r; }
  return null;
}
const clone = (v) => JSON.parse(JSON.stringify(v));

// ---- the PowerShell text ---------------------------------------------------------------------------------------------------------------------------------

const ps = (s) => String(s);
function realScript({ depth = 4, limit = 60, exact = true, window: filter } = {}) {
  const full = uia.uiaScript({ depth, limit, exact, ...(filter === undefined ? {} : { window: filter }) });
  const i = full.indexOf('$mmdepth = ');
  if (i < 0 || full.indexOf('$mmcut = {', i) < 0) throw new Error('uia-sim: the script has no $mmdepth / $mmcut statement any more');
  return full.slice(i);
}

// The real text of win.keyScript({ keys, check: { confirmed } }) from the statement `$mmkt = ''` on (without the C# helper and the assembly loading before it).
function realKeyScript({ keys = 'enter', confirmed } = {}) {
  const full = win.keyScript({ keys, check: { confirmed } });
  const i = full.indexOf("$mmkt = ''; $mmkn = ''; $mmki = ''");
  if (i < 0) throw new Error("uia-sim: the key script has no `$mmkt = ''` statement any more");
  return full.slice(i);
}

function section(name, sc, opts) {
  const json = JSON.stringify(sc.root ? sc : { fg: 500, root: sc });
  if (/'@/.test(json)) throw new Error('uia-sim: a scenario text must not contain the end of a here-string');
  const body = opts && opts.key ? realKeyScript(opts.key) : realScript(opts);
  if (/'@/.test(body)) throw new Error('uia-sim: a script text must not contain the end of a here-string');
  return [
    `Write-Output 'SIMBEGIN ${name}'`,
    `$simjson = @'\n${json}\n'@`,
    '[MMSim]::Load($simjson)',
    ...(opts && opts.key ? [] : ["Write-Output 'MMUIAPROV 1'"]),
    `try { & { ${body} } } catch { Write-Output ('SIMERROR ' + $_.Exception.GetType().Name + ': ' + $_.Exception.Message) }`,
    "Write-Output ('SIMKEYS ' + ([MMSim]::KeyLog -join ','))",
    "Write-Output ('SIMCOUNT ' + [MMSim]::CountsJson())",
    `Write-Output 'SIMEND ${name}'`,
  ].join('\n');
}

const PRELUDE = () => [
  "$ErrorActionPreference = 'Stop'", "$ProgressPreference = 'SilentlyContinue'",
  `$simcs = @'\n${SIM_CS}\n'@`,
  'Add-Type -TypeDefinition $simcs -Language CSharp',
].join('\n');

function simScript(sc, opts = {}) {
  return [PRELUDE(), section('S', sc, opts)].join('\n') + '\n';
}

// Many scenarios in one text: items { name, scenario, depth, limit, exact }; `self: true` adds the simulator's own checks first (on the base browser tree).
function simBatch(items, { self = true } = {}) {
  const parts = [PRELUDE()];
  if (self) parts.push("Write-Output 'SIMBEGIN SELF'", `$simjson = @'\n${JSON.stringify(scenario([browserWindow()]))}\n'@`, '[MMSim]::Load($simjson)', SELF_CHECKS, "Write-Output 'SIMEND SELF'");
  for (const it of items) parts.push(section(it.name, it.scenario, it));
  return parts.join('\n') + '\n';
}

// The text between SIMBEGIN <name> and SIMEND <name> lines of the output -> { name: { stdout, count, error } }
function splitOutput(out) {
  const res = {};
  let cur = null;
  for (const raw of String(out).split(/\r?\n/)) {
    let m = /^SIMBEGIN (\S+)$/.exec(raw);
    if (m) { cur = { name: m[1], lines: [], count: null, error: null, ended: false }; res[m[1]] = cur; continue; }
    if (!cur) continue;
    if (/^SIMEND /.test(raw)) { cur.ended = true; cur = null; continue; }
    if ((m = /^SIMCOUNT (.*)$/.exec(raw))) { try { cur.count = JSON.parse(m[1]); } catch { cur.count = null; } continue; }
    if ((m = /^SIMERROR (.*)$/.exec(raw))) { cur.error = m[1]; continue; }
    if ((m = /^SIMKEYS (.*)$/.exec(raw))) { cur.keys = m[1] ? m[1].trim().split(',') : []; continue; }
    cur.lines.push(raw);
  }
  for (const k of Object.keys(res)) res[k].stdout = res[k].lines.join('\n');
  return res;
}

module.exports = { simScript, simBatch, splitOutput, SIM_CS, SELF_CHECKS, realScript, realKeyScript, browserWindow, docNode, pageControls, linkGrid, pane, desktop, scenario, find, clone, nest,
  PAGE, WINDOW_TITLE, DOC_NAME, DOC_URL, ps };
