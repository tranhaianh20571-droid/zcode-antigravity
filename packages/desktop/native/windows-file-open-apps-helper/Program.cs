using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;

[ComImport, Guid("973810AE-9599-4B88-9E4D-6EE98C9552DA"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IEnumAssocHandlers {
  [PreserveSig] int Next(uint count, [MarshalAs(UnmanagedType.Interface)] out IAssocHandler handler, out uint fetched);
}
[ComImport, Guid("F04061AC-1659-4A3F-A954-775AA57FC083"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAssocHandler {
  [PreserveSig] int GetName([MarshalAs(UnmanagedType.LPWStr)] out string name);
  [PreserveSig] int GetUIName([MarshalAs(UnmanagedType.LPWStr)] out string name);
  [PreserveSig] int GetIconLocation([MarshalAs(UnmanagedType.LPWStr)] out string path, out int index);
  [PreserveSig] int IsRecommended();
  [PreserveSig] int MakeDefault([MarshalAs(UnmanagedType.LPWStr)] string description);
  [PreserveSig] int Invoke([MarshalAs(UnmanagedType.Interface)] IDataObject data);
}
[ComImport, Guid("71E806FB-8DEE-46FC-BF8C-7748A8A1AE13"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IObjectWithProgID {
  [PreserveSig] int SetProgID([MarshalAs(UnmanagedType.LPWStr)] string id);
  [PreserveSig] int GetProgID([MarshalAs(UnmanagedType.LPWStr)] out string id);
}
[ComImport, Guid("36DB0196-9665-46D1-9BA7-D3709EECF9ED"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IObjectWithAppUserModelID {
  [PreserveSig] int SetAppID([MarshalAs(UnmanagedType.LPWStr)] string id);
  [PreserveSig] int GetAppID([MarshalAs(UnmanagedType.LPWStr)] out string id);
}
[ComImport, Guid("4E530B0A-E611-4C77-A3AC-9031D022281B"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IApplicationAssociationRegistration {
  [PreserveSig] int QueryCurrentDefault([MarshalAs(UnmanagedType.LPWStr)] string query, int type, int level, [MarshalAs(UnmanagedType.LPWStr)] out string id);
}
[ComImport, Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IShellItem {
  [PreserveSig] int BindToHandler(IntPtr context, ref Guid handler, ref Guid iid, [MarshalAs(UnmanagedType.Interface)] out IDataObject data);
}

public class HelperRequest {
  public string action;
  public string path;
  public bool? includeIcons;
  public string[] skipIconIdentities;
  public string applicationId;
}

// 轻量 JSON 解析：避免 .NET Framework DataContractJsonSerializer 首次反射初始化耗时（~500ms）。
public static class JsonIn {
  public static object Parse(string text) {
    int index = 0;
    object value = ParseValue(text, ref index);
    SkipWhitespace(text, ref index);
    if (index != text.Length) throw new FormatException("trailing_json");
    return value;
  }
  static void SkipWhitespace(string text, ref int index) {
    while (index < text.Length) {
      char c = text[index];
      if (c == ' ' || c == '\t' || c == '\r' || c == '\n' || c == '\uFEFF') index++;
      else break;
    }
  }
  static object ParseValue(string text, ref int index) {
    SkipWhitespace(text, ref index);
    if (index >= text.Length) throw new FormatException("unexpected_end");
    char c = text[index];
    if (c == '{') return ParseObject(text, ref index);
    if (c == '[') return ParseArray(text, ref index);
    if (c == '"') return ParseString(text, ref index);
    if (c == 't' && Matches(text, index, "true")) { index += 4; return true; }
    if (c == 'f' && Matches(text, index, "false")) { index += 5; return false; }
    if (c == 'n' && Matches(text, index, "null")) { index += 4; return null; }
    return ParseNumber(text, ref index);
  }
  static bool Matches(string text, int index, string expected) {
    return index + expected.Length <= text.Length &&
      String.CompareOrdinal(text, index, expected, 0, expected.Length) == 0;
  }
  static Dictionary<string, object> ParseObject(string text, ref int index) {
    var result = new Dictionary<string, object>(StringComparer.Ordinal);
    index++;
    SkipWhitespace(text, ref index);
    if (index < text.Length && text[index] == '}') { index++; return result; }
    while (true) {
      SkipWhitespace(text, ref index);
      if (index >= text.Length || text[index] != '"') throw new FormatException("expected_key");
      string key = ParseString(text, ref index);
      SkipWhitespace(text, ref index);
      if (index >= text.Length || text[index] != ':') throw new FormatException("expected_colon");
      index++;
      result[key] = ParseValue(text, ref index);
      SkipWhitespace(text, ref index);
      if (index >= text.Length) throw new FormatException("unterminated_object");
      char c = text[index++];
      if (c == '}') return result;
      if (c != ',') throw new FormatException("expected_comma");
    }
  }
  static List<object> ParseArray(string text, ref int index) {
    var result = new List<object>();
    index++;
    SkipWhitespace(text, ref index);
    if (index < text.Length && text[index] == ']') { index++; return result; }
    while (true) {
      result.Add(ParseValue(text, ref index));
      SkipWhitespace(text, ref index);
      if (index >= text.Length) throw new FormatException("unterminated_array");
      char c = text[index++];
      if (c == ']') return result;
      if (c != ',') throw new FormatException("expected_comma");
    }
  }
  static string ParseString(string text, ref int index) {
    index++;
    var sb = new StringBuilder();
    while (index < text.Length) {
      char c = text[index++];
      if (c == '"') return sb.ToString();
      if (c == '\\') {
        if (index >= text.Length) throw new FormatException("bad_escape");
        char e = text[index++];
        switch (e) {
          case '"': sb.Append('"'); break;
          case '\\': sb.Append('\\'); break;
          case '/': sb.Append('/'); break;
          case 'b': sb.Append('\b'); break;
          case 'f': sb.Append('\f'); break;
          case 'n': sb.Append('\n'); break;
          case 'r': sb.Append('\r'); break;
          case 't': sb.Append('\t'); break;
          case 'u':
            if (index + 4 > text.Length) throw new FormatException("bad_unicode");
            sb.Append((char)Convert.ToInt32(text.Substring(index, 4), 16));
            index += 4;
            break;
          default: throw new FormatException("bad_escape");
        }
      } else sb.Append(c);
    }
    throw new FormatException("unterminated_string");
  }
  static object ParseNumber(string text, ref int index) {
    int start = index;
    while (index < text.Length) {
      char c = text[index];
      if ((c >= '0' && c <= '9') || c == '-' || c == '+' || c == '.' || c == 'e' || c == 'E') index++;
      else break;
    }
    if (start == index) throw new FormatException("unexpected_char");
    string raw = text.Substring(start, index - start);
    double parsed;
    if (Double.TryParse(raw, System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out parsed)) return parsed;
    return raw;
  }
}

public class FileAppRecord {
  public string key;
  public string identity;
  public string name;
  public string iconPath;
  public int iconIndex;
  public int iconLocationHresult;
  public string iconDataUrl;
  public string suiteIconPath;
  public string suiteIconDataUrl;
  public string progId;
  public string appId;
  public string executablePath;
  public bool isDefault;
}
public class DefaultAssociation {
  public string progId;
  public string appId;
  public string executable;
}
public class FileApplicationQuery {
  public List<FileAppRecord> applications = new List<FileAppRecord>();
  public DefaultAssociation defaultAssociation;
}

public static class JsonOut {
  public static string Str(string value) {
    if (value == null) return "null";
    var sb = new StringBuilder(value.Length + 2);
    sb.Append('"');
    foreach (char c in value) {
      switch (c) {
        case '"': sb.Append("\\\""); break;
        case '\\': sb.Append("\\\\"); break;
        case '\b': sb.Append("\\b"); break;
        case '\f': sb.Append("\\f"); break;
        case '\n': sb.Append("\\n"); break;
        case '\r': sb.Append("\\r"); break;
        case '\t': sb.Append("\\t"); break;
        default:
          if (c < 0x20) sb.Append("\\u").Append(((int)c).ToString("x4"));
          else sb.Append(c);
          break;
      }
    }
    sb.Append('"');
    return sb.ToString();
  }
}

public static class WindowsAssociationIcon {
  const int IconSize = 48;
  [DllImport("shell32.dll", EntryPoint = "SHDefExtractIconW", CharSet = CharSet.Unicode)]
  static extern int SHDefExtractIcon(string file, int index, uint flags, out IntPtr large, out IntPtr small, uint size);
  [DllImport("shlwapi.dll", EntryPoint = "SHLoadIndirectString", CharSet = CharSet.Unicode)]
  static extern int SHLoadIndirectString(string source, StringBuilder output, uint length, IntPtr reserved);
  [DllImport("user32.dll")]
  static extern bool DestroyIcon(IntPtr icon);

  static string Encode(System.Drawing.Image image) {
    using (var output = new MemoryStream()) {
      image.Save(output, System.Drawing.Imaging.ImageFormat.Png);
      if (output.Length > 65536) return null;
      return "data:image/png;base64," + Convert.ToBase64String(output.ToArray());
    }
  }

  static string ReadResource(string path, int index) {
    IntPtr large = IntPtr.Zero, small = IntPtr.Zero;
    try {
      int result = SHDefExtractIcon(path, index, 0, out large, out small, IconSize | (16u << 16));
      if (result != 0 || large == IntPtr.Zero) return null;
      // FromHandle 不接管原始 HICON；只释放克隆，原始大小图标在 finally 各释放一次。
      using (var icon = (System.Drawing.Icon)System.Drawing.Icon.FromHandle(large).Clone())
      using (var bitmap = icon.ToBitmap()) return Encode(bitmap);
    } finally {
      if (large != IntPtr.Zero) DestroyIcon(large);
      if (small != IntPtr.Zero && small != large) DestroyIcon(small);
    }
  }

  public static string Read(string rawPath, int index) {
    try {
      if (String.IsNullOrWhiteSpace(rawPath)) return null;
      string path = rawPath.Trim();
      // package/ms-resource 是间接资源，不是磁盘路径；先让系统解析，再检查真实图片。
      if (path.StartsWith("@", StringComparison.Ordinal)) {
        var resolved = new StringBuilder(32768);
        if (SHLoadIndirectString(path, resolved, (uint)resolved.Capacity, IntPtr.Zero) != 0) return null;
        path = resolved.ToString();
      }
      path = Environment.ExpandEnvironmentVariables(path);
      // 图标仅访问系统返回的本机固定盘路径，不把 URI、UNC 或设备路径当普通文件读取。
      if (path.Length < 3 || !Char.IsLetter(path[0]) || path[1] != ':' || (path[2] != '\\' && path[2] != '/')) return null;
      if (!File.Exists(path)) return null;
      string extension = Path.GetExtension(path).ToLowerInvariant();
      if (extension == ".exe" || extension == ".dll" || extension == ".icl" || extension == ".ico") return ReadResource(path, index);
      if (new FileInfo(path).Length > 8 * 1024 * 1024) return null;
      using (var source = System.Drawing.Image.FromFile(path)) {
        if (source.Width < 1 || source.Height < 1 || source.Width > 1024 || source.Height > 1024) return null;
        using (var bitmap = new System.Drawing.Bitmap(IconSize, IconSize, System.Drawing.Imaging.PixelFormat.Format32bppArgb)) {
          using (var graphics = System.Drawing.Graphics.FromImage(bitmap)) {
            graphics.Clear(System.Drawing.Color.Transparent);
            graphics.InterpolationMode = System.Drawing.Drawing2D.InterpolationMode.HighQualityBicubic;
            double scale = Math.Min((double)IconSize / source.Width, (double)IconSize / source.Height);
            int width = Math.Max(1, (int)Math.Round(source.Width * scale));
            int height = Math.Max(1, (int)Math.Round(source.Height * scale));
            graphics.DrawImage(source, (IconSize - width) / 2, (IconSize - height) / 2, width, height);
          }
          return Encode(bitmap);
        }
      }
    } catch { return null; }
  }
}

public static class FileOpenAppsHelper {
  const string WpsSuiteAppId = "Kingsoft.Office.KPrometheus";

  [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
  static extern int SHAssocEnumHandlers(string extension, uint filter, out IEnumAssocHandlers handlers);
  [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
  static extern int SHCreateItemFromParsingName(string path, IntPtr context, ref Guid iid, out IShellItem item);
  [DllImport("shlwapi.dll", CharSet = CharSet.Unicode)]
  static extern uint AssocQueryString(uint flags, uint kind, string assoc, string extra, StringBuilder output, ref uint length);

  class HandlerEntry {
    public IAssocHandler handler;
    public FileAppRecord record;
  }
  class Enumeration {
    public FileApplicationQuery query = new FileApplicationQuery();
    public List<HandlerEntry> entries = new List<HandlerEntry>();
  }

  static string ReadAssociation(string association, uint kind) {
    if (String.IsNullOrWhiteSpace(association)) return null;
    uint length = 32768;
    var value = new StringBuilder((int)length);
    try {
      return AssocQueryString(0, kind, association, null, value, ref length) == 0 ? value.ToString() : null;
    } catch { return null; }
  }

  static DefaultAssociation ReadEffectiveDefault(string extension) {
    object registration = null;
    try {
      registration = Activator.CreateInstance(Type.GetTypeFromCLSID(new Guid("591209C7-767B-42B2-9FBA-44EE4615F2C7")));
      string progId;
      // AL_EFFECTIVE 返回 Shell 实际会打开的关联；UserChoice 注册值可能未实际生效。
      if (((IApplicationAssociationRegistration)registration).QueryCurrentDefault(extension, 0, 1, out progId) != 0 || String.IsNullOrWhiteSpace(progId)) return null;
      return new DefaultAssociation { progId = progId, appId = ReadAssociation(progId, 21), executable = ReadAssociation(progId, 2) };
    } catch { return null; }
    finally { if (registration != null) Marshal.ReleaseComObject(registration); }
  }

  static string ReadProgId(IAssocHandler handler) {
    try { string value; return ((IObjectWithProgID)handler).GetProgID(out value) == 0 ? value : null; }
    catch { return null; }
  }

  static string ReadAppId(IAssocHandler handler) {
    try { string value; return ((IObjectWithAppUserModelID)handler).GetAppID(out value) == 0 ? value : null; }
    catch { return null; }
  }

  static bool IsDriveLocalTarget(string path) {
    if (String.IsNullOrEmpty(path) || path.IndexOf('\0') >= 0) return false;
    if (path.Length < 3 || !Char.IsLetter(path[0]) || path[1] != ':') return false;
    return path[2] == '\\' || path[2] == '/';
  }

  static string ReadExecutablePath(string key, string progId, string iconPath) {
    if (IsWin32Absolute(key) && File.Exists(key)) return key;
    string fromProgId = ReadAssociation(progId, 2);
    if (!String.IsNullOrWhiteSpace(fromProgId)) {
      string trimmed = fromProgId.Trim().Trim('"');
      if (trimmed.Length > 0) return trimmed;
    }
    if (!String.IsNullOrWhiteSpace(iconPath)) {
      string icon = iconPath.Trim().Trim('"');
      if (IsWin32Absolute(icon) && icon.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)) return icon;
    }
    return null;
  }

  static string ResolveSuiteTarget(string suiteId) {
    object shell = null;
    object folder = null;
    object item = null;
    try {
      Type shellType = Type.GetTypeFromProgID("Shell.Application");
      if (shellType == null) return null;
      shell = Activator.CreateInstance(shellType);
      folder = shellType.InvokeMember("NameSpace", BindingFlags.InvokeMethod, null, shell, new object[] { "shell:AppsFolder" });
      if (folder == null) return null;
      item = folder.GetType().InvokeMember("ParseName", BindingFlags.InvokeMethod, null, folder, new object[] { suiteId });
      if (item == null) return null;
      object appUserModelId = item.GetType().InvokeMember("ExtendedProperty", BindingFlags.InvokeMethod, null, item, new object[] { "System.AppUserModel.ID" });
      if (!String.Equals(Convert.ToString(appUserModelId), suiteId, StringComparison.OrdinalIgnoreCase)) return null;
      object target = item.GetType().InvokeMember("ExtendedProperty", BindingFlags.InvokeMethod, null, item, new object[] { "System.Link.TargetParsingPath" });
      string value = Convert.ToString(target);
      return String.IsNullOrWhiteSpace(value) ? null : value;
    } catch { return null; }
    finally {
      ReleaseCom(item);
      ReleaseCom(folder);
      ReleaseCom(shell);
    }
  }

  static void ReleaseCom(object value) {
    if (value != null && Marshal.IsComObject(value)) {
      try { Marshal.ReleaseComObject(value); } catch { }
    }
  }

  static Enumeration Enumerate(string path, bool includeIcons, HashSet<string> skip) {
    var result = new Enumeration();
    var extension = Path.GetExtension(path);
    if (String.IsNullOrEmpty(extension)) return result;
    result.query.defaultAssociation = ReadEffectiveDefault(extension);
    IEnumAssocHandlers handlers;
    if (SHAssocEnumHandlers(extension, 1, out handlers) < 0 || handlers == null) return result;
    try {
      IAssocHandler handler;
      uint fetched;
      while (handlers.Next(1, out handler, out fetched) == 0 && fetched == 1) {
        bool keep = false;
        try {
          string key, name, icon;
          int index;
          if (handler.GetName(out key) < 0 || handler.GetUIName(out name) < 0) continue;
          int iconResult = handler.GetIconLocation(out icon, out index);
          if (String.IsNullOrEmpty(key) || String.IsNullOrEmpty(name)) continue;
          string progId = ReadProgId(handler);
          string appId = ReadAppId(handler);
          // wps.exe 是共享启动载体，Writer 图不能冒充 WPS 套件总图。
          bool suiteHandler = String.Equals(appId, WpsSuiteAppId, StringComparison.OrdinalIgnoreCase);
          string identity = File.Exists(key)
            ? "windows-executable:" + Path.GetFullPath(key).ToLowerInvariant()
            : "windows-handler:" + key.ToLowerInvariant();
          string iconPath = icon;
          string iconIdentity = (!suiteHandler && !String.IsNullOrEmpty(iconPath)) ? iconPath + "," + index : null;
          bool skipIcon = includeIcons && iconIdentity != null && skip != null && skip.Contains(iconIdentity);
          string iconDataUrl = null;
          if (includeIcons && !suiteHandler && iconResult == 0 && !skipIcon) {
            iconDataUrl = WindowsAssociationIcon.Read(iconPath, index);
          }
          var record = new FileAppRecord {
            key = key,
            name = name,
            identity = identity,
            iconPath = iconPath,
            iconIndex = index,
            iconLocationHresult = iconResult,
            iconDataUrl = iconDataUrl,
            progId = progId,
            appId = appId,
            executablePath = ReadExecutablePath(key, progId, iconPath),
            isDefault = false
          };
          result.query.applications.Add(record);
          result.entries.Add(new HandlerEntry { handler = handler, record = record });
          keep = true;
        } finally {
          if (!keep && handler != null) {
            try { Marshal.ReleaseComObject(handler); } catch { }
          }
        }
      }
    } catch {
      ReleaseEntries(result.entries);
      result.entries.Clear();
      throw;
    } finally {
      if (handlers != null) Marshal.ReleaseComObject(handlers);
    }
    if (includeIcons && result.query.applications.Count > 0) {
      var suiteRows = new List<FileAppRecord>();
      foreach (var row in result.query.applications) {
        if (String.Equals(row.appId, WpsSuiteAppId, StringComparison.OrdinalIgnoreCase)) suiteRows.Add(row);
      }
      if (suiteRows.Count > 0) {
        string suiteTarget = ResolveSuiteTarget(WpsSuiteAppId);
        if (!String.IsNullOrEmpty(suiteTarget)) {
          string trimmed = suiteTarget.Trim();
          bool skipSuite = IsDriveLocalTarget(trimmed) && skip != null && skip.Contains(trimmed + ",0");
          string suiteIcon = skipSuite ? null : WindowsAssociationIcon.Read(suiteTarget, 0);
          foreach (var row in suiteRows) {
            row.suiteIconPath = suiteTarget;
            row.suiteIconDataUrl = suiteIcon;
          }
        }
      }
    }
    ApplyDefaultAssociation(result.query);
    return result;
  }

  static void ReleaseEntries(List<HandlerEntry> entries) {
    foreach (var entry in entries) {
      if (entry.handler != null) {
        try { Marshal.ReleaseComObject(entry.handler); } catch { }
      }
    }
  }

  static string Identifier(string value) {
    return String.IsNullOrEmpty(value) ? "" : value.Trim().ToLowerInvariant();
  }

  static string Executable(string value) {
    if (String.IsNullOrEmpty(value) || !IsWin32Absolute(value)) return "";
    return NormalizeWin32(value).ToLowerInvariant();
  }

  static void ApplyDefaultAssociation(FileApplicationQuery query) {
    var candidates = query.applications;
    string selectedKey = "";
    var association = query.defaultAssociation;
    if (association != null) {
      string expectedProgId = Identifier(association.progId);
      if (expectedProgId.Length > 0) {
        var matching = new List<FileAppRecord>();
        foreach (var app in candidates) if (Identifier(app.progId) == expectedProgId) matching.Add(app);
        if (matching.Count > 0) {
          candidates = matching;
          if (SingleKeyOrNull(matching, out selectedKey)) goto done;
        }
      }
      string expectedAppId = Identifier(association.appId);
      if (expectedAppId.Length > 0) {
        var matching = new List<FileAppRecord>();
        foreach (var app in candidates) if (Identifier(app.appId) == expectedAppId) matching.Add(app);
        if (matching.Count > 0) {
          candidates = matching;
          if (SingleKeyOrNull(matching, out selectedKey)) goto done;
        }
      }
      string expectedExecutable = Executable(association.executable);
      if (expectedExecutable.Length > 0) {
        var matching = new List<FileAppRecord>();
        foreach (var app in candidates) if (Executable(app.key) == expectedExecutable) matching.Add(app);
        if (matching.Count > 0) {
          candidates = matching;
          if (SingleKeyOrNull(matching, out selectedKey)) goto done;
        }
      }
    }
  done:
    foreach (var app in query.applications) {
      string key = Executable(app.key);
      if (key.Length == 0) key = Identifier(app.key);
      app.isDefault = selectedKey.Length > 0 && key == selectedKey;
    }
  }

  static bool SingleKeyOrNull(List<FileAppRecord> matching, out string selectedKey) {
    selectedKey = "";
    var keys = new HashSet<string>(StringComparer.Ordinal);
    foreach (var app in matching) {
      string key = Executable(app.key);
      if (key.Length == 0) key = Identifier(app.key);
      if (key.Length > 0) keys.Add(key);
    }
    if (keys.Count != 1) return false;
    foreach (var key in keys) selectedKey = key;
    return true;
  }

  static bool IsWin32Absolute(string path) {
    if (String.IsNullOrEmpty(path)) return false;
    if (path[0] == '/' || path[0] == '\\') return true;
    return path.Length >= 3 && Char.IsLetter(path[0]) && path[1] == ':' && (path[2] == '\\' || path[2] == '/');
  }

  static string NormalizeWin32(string path) {
    if (String.IsNullOrEmpty(path)) return ".";
    string p = path.Replace('/', '\\');
    bool unc = p.StartsWith("\\\\", StringComparison.Ordinal);
    bool driveAbs = p.Length >= 3 && Char.IsLetter(p[0]) && p[1] == ':' && p[2] == '\\';
    bool rooted = !unc && !driveAbs && p.StartsWith("\\", StringComparison.Ordinal);
    bool trailing = p.Length > 1 && p[p.Length - 1] == '\\' && !driveAbs && !unc;
    bool driveTrailing = driveAbs && p.Length > 3 && p[p.Length - 1] == '\\';
    if (unc) {
      string body = p.Substring(2);
      var segments = SplitAndNormalize(body, true);
      if (segments.Count == 0) return "\\\\";
      var sb = new StringBuilder("\\\\");
      for (int i = 0; i < segments.Count; i++) {
        if (i > 0) sb.Append('\\');
        sb.Append(segments[i]);
      }
      if (p.Length > 2 && p[p.Length - 1] == '\\' && segments.Count > 2) sb.Append('\\');
      return sb.ToString();
    }
    if (driveAbs) {
      string prefix = p.Substring(0, 2) + "\\";
      var segments = SplitAndNormalize(p.Substring(3), false);
      if (segments.Count == 0) return prefix;
      var sb = new StringBuilder(prefix);
      for (int i = 0; i < segments.Count; i++) {
        if (i > 0) sb.Append('\\');
        sb.Append(segments[i]);
      }
      if (driveTrailing) sb.Append('\\');
      return sb.ToString();
    }
    if (rooted) {
      var segments = SplitAndNormalize(p.Substring(1), false);
      var sb = new StringBuilder("\\");
      for (int i = 0; i < segments.Count; i++) {
        if (i > 0) sb.Append('\\');
        sb.Append(segments[i]);
      }
      if (trailing && segments.Count > 0) sb.Append('\\');
      return sb.ToString();
    }
    // 相对路径（含裸应用名）按 Node win32.normalize 语义折叠 . 与 ..；裸名称保持原样。
    if (p.IndexOf('\\') < 0 && p.IndexOf(':') < 0) return p == "" ? "." : p;
    var rel = SplitAndNormalize(p, false);
    var relOut = new StringBuilder();
    for (int i = 0; i < rel.Count; i++) {
      if (i > 0) relOut.Append('\\');
      relOut.Append(rel[i]);
    }
    string value = relOut.ToString();
    if (value.Length == 0) value = ".";
    if (value.Length >= 2 && Char.IsLetter(value[0]) && value[1] == ':') return value;
    if (!value.StartsWith(".\\", StringComparison.Ordinal) && !value.StartsWith("..\\", StringComparison.Ordinal) && value != ".." && value[0] != '\\' && value[0] != ':') {
      // Node 对包含盘符样式但非绝对的前缀会加 .\，但 handler 正常 key 不会走到这里。
    }
    return value;
  }

  static List<string> SplitAndNormalize(string input, bool keepLeadingRoots) {
    var raw = input.Split('\\');
    var segments = new List<string>();
    foreach (var seg in raw) {
      if (seg.Length == 0 || seg == ".") continue;
      if (seg == "..") {
        if (segments.Count > 0 && segments[segments.Count - 1] != "..") segments.RemoveAt(segments.Count - 1);
        else if (!keepLeadingRoots) segments.Add("..");
        continue;
      }
      segments.Add(seg);
    }
    return segments;
  }

  static string NormalizeApplicationKey(string key) {
    if (String.IsNullOrEmpty(key)) return ".";
    bool drive = key.Length >= 3 && Char.IsLetter(key[0]) && key[1] == ':' && (key[2] == '\\' || key[2] == '/');
    bool unc = key.Length >= 2 && key[0] == '\\' && key[1] == '\\';
    string normalized = NormalizeWin32(key);
    return (drive || unc) ? normalized.ToLowerInvariant() : normalized;
  }

  static string ApplicationId(string key) {
    string normalized = NormalizeApplicationKey(key);
    using (var sha = SHA256.Create()) {
      byte[] hash = sha.ComputeHash(Encoding.UTF8.GetBytes(normalized));
      var sb = new StringBuilder("file-app:", hash.Length * 2 + 9);
      foreach (byte b in hash) sb.Append(b.ToString("x2"));
      return sb.ToString();
    }
  }

  static string ApplicationIdentity(FileAppRecord app) {
    if (!String.IsNullOrEmpty(app.identity) && app.identity.Trim().Length > 0) return app.identity.Trim();
    return "path:" + NormalizeApplicationKey(app.key);
  }

  static int InstallationRank(string key) {
    string path = key.Replace('\\', '/').ToLowerInvariant();
    if (Regex.IsMatch(path, @"^[a-z]:/program files(?: \(x86\))?/")) return 0;
    if (path.IndexOf("/appdata/local/programs/", StringComparison.Ordinal) >= 0) return 1;
    return 2;
  }

  static int PreferApplication(FileAppRecord left, FileAppRecord right) {
    int compare = (right.isDefault ? 1 : 0) - (left.isDefault ? 1 : 0);
    if (compare != 0) return compare;
    compare = InstallationRank(left.key) - InstallationRank(right.key);
    if (compare != 0) return compare;
    compare = String.Compare(NormalizeApplicationKey(left.key), NormalizeApplicationKey(right.key), StringComparison.Ordinal);
    return compare;
  }

  static void InvokeHandler(IAssocHandler handler, string path) {
    var itemId = new Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE");
    IShellItem item;
    Marshal.ThrowExceptionForHR(SHCreateItemFromParsingName(path, IntPtr.Zero, ref itemId, out item));
    try {
      var handlerId = new Guid("B8C0BD9F-ED24-455C-83E6-D5390C4FE8C4");
      var dataId = new Guid("0000010E-0000-0000-C000-000000000046");
      IDataObject data;
      Marshal.ThrowExceptionForHR(item.BindToHandler(IntPtr.Zero, ref handlerId, ref dataId, out data));
      try { Marshal.ThrowExceptionForHR(handler.Invoke(data)); }
      finally { Marshal.ReleaseComObject(data); }
    } finally { Marshal.ReleaseComObject(item); }
  }

  public static string Query(string path, bool includeIcons, HashSet<string> skip) {
    var enumeration = Enumerate(path, includeIcons, skip);
    try {
      return SerializeQuery(enumeration.query);
    } finally {
      ReleaseEntries(enumeration.entries);
    }
  }

  public static string OpenById(string path, string applicationId) {
    // Shell 解析名只接受规范 Windows 路径；正斜杠会让 SHCreateItemFromParsingName 返回 E_INVALIDARG。
    path = Path.GetFullPath(path);
    var enumeration = Enumerate(path, false, new HashSet<string>(StringComparer.OrdinalIgnoreCase));
    try {
      var unique = new Dictionary<string, HandlerEntry>(StringComparer.Ordinal);
      foreach (var entry in enumeration.entries) {
        string identity = ApplicationIdentity(entry.record);
        HandlerEntry previous;
        if (!unique.TryGetValue(identity, out previous) || PreferApplication(entry.record, previous.record) < 0) {
          unique[identity] = entry;
        }
      }
      HandlerEntry selected = null;
      foreach (var entry in unique.Values) {
        if (String.Equals(ApplicationId(entry.record.key), applicationId, StringComparison.Ordinal)) {
          selected = entry;
          break;
        }
      }
      if (selected == null) return "{\"success\":false,\"error\":\"application_not_available\"}";
      InvokeHandler(selected.handler, path);
      return "{\"success\":true,\"identity\":" + JsonOut.Str(ApplicationIdentity(selected.record)) +
        ",\"key\":" + JsonOut.Str(selected.record.key) + "}";
    } finally {
      ReleaseEntries(enumeration.entries);
    }
  }

  static string SerializeQuery(FileApplicationQuery query) {
    var sb = new StringBuilder();
    sb.Append("{\"applications\":[");
    for (int i = 0; i < query.applications.Count; i++) {
      var r = query.applications[i];
      if (i > 0) sb.Append(',');
      sb.Append("{\"key\":").Append(JsonOut.Str(r.key))
        .Append(",\"identity\":").Append(JsonOut.Str(r.identity))
        .Append(",\"name\":").Append(JsonOut.Str(r.name))
        .Append(",\"iconPath\":").Append(JsonOut.Str(r.iconPath))
        .Append(",\"iconIndex\":").Append(r.iconIndex)
        .Append(",\"iconLocationHresult\":").Append(r.iconLocationHresult)
        .Append(",\"iconDataUrl\":").Append(JsonOut.Str(r.iconDataUrl))
        .Append(",\"suiteIconPath\":").Append(JsonOut.Str(r.suiteIconPath))
        .Append(",\"suiteIconDataUrl\":").Append(JsonOut.Str(r.suiteIconDataUrl))
        .Append(",\"progId\":").Append(JsonOut.Str(r.progId))
        .Append(",\"appId\":").Append(JsonOut.Str(r.appId))
        .Append(",\"executablePath\":").Append(JsonOut.Str(r.executablePath))
        .Append(",\"isDefault\":").Append(r.isDefault ? "true" : "false")
        .Append('}');
    }
    sb.Append("],\"defaultAssociation\":");
    var d = query.defaultAssociation;
    if (d == null) sb.Append("null");
    else {
      sb.Append("{\"progId\":").Append(JsonOut.Str(d.progId))
        .Append(",\"appId\":").Append(JsonOut.Str(d.appId))
        .Append(",\"executable\":").Append(JsonOut.Str(d.executable))
        .Append('}');
    }
    sb.Append('}');
    return sb.ToString();
  }

  static HelperRequest ReadRequest() {
    string text;
    using (var reader = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false))) {
      text = reader.ReadToEnd();
    }
    if (String.IsNullOrWhiteSpace(text)) return null;
    object parsed = JsonIn.Parse(text);
    var dict = parsed as Dictionary<string, object>;
    if (dict == null) return null;
    var request = new HelperRequest();
    object value;
    if (dict.TryGetValue("action", out value) && value is string) request.action = (string)value;
    if (dict.TryGetValue("path", out value) && value is string) request.path = (string)value;
    if (dict.TryGetValue("includeIcons", out value) && value is bool) request.includeIcons = (bool)value;
    if (dict.TryGetValue("applicationId", out value) && value is string) request.applicationId = (string)value;
    if (dict.TryGetValue("skipIconIdentities", out value)) {
      var list = value as List<object>;
      if (list != null) {
        var identities = new List<string>();
        foreach (var item in list) if (item is string) identities.Add((string)item);
        request.skipIconIdentities = identities.ToArray();
      }
    }
    return request;
  }

  static void WriteStdout(string text) {
    byte[] bytes = new UTF8Encoding(false).GetBytes(text);
    using (var stdout = Console.OpenStandardOutput()) {
      stdout.Write(bytes, 0, bytes.Length);
      stdout.Flush();
    }
  }

  [STAThread]
  static int Main(string[] args) {
    try {
      if (args != null && Array.IndexOf(args, "--version") >= 0) {
        WriteStdout("ZCODE_FILE_OPEN_APPS_HELPER\t1\t" + GetArchitecture() + "\n");
        return 0;
      }
      HelperRequest request;
      try { request = ReadRequest(); }
      catch { return 2; }
      if (request == null || String.IsNullOrWhiteSpace(request.path) || String.IsNullOrWhiteSpace(request.action)) return 2;
      if (String.Equals(request.action, "query", StringComparison.OrdinalIgnoreCase)) {
        bool includeIcons = request.includeIcons == null || request.includeIcons.Value;
        var skip = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        if (request.skipIconIdentities != null) {
          foreach (var identity in request.skipIconIdentities) {
            if (!String.IsNullOrEmpty(identity)) skip.Add(identity);
          }
        }
        WriteStdout(Query(request.path, includeIcons, skip));
        return 0;
      }
      if (String.Equals(request.action, "open", StringComparison.OrdinalIgnoreCase)) {
        if (String.IsNullOrWhiteSpace(request.applicationId)) return 2;
        WriteStdout(OpenById(request.path, request.applicationId));
        return 0;
      }
      return 2;
    } catch (Exception error) {
      try { Console.Error.WriteLine(error.Message); } catch { }
      return 1;
    }
  }

  static string GetArchitecture() {
    return IntPtr.Size == 8 ? "x64" : "x86";
  }
}
