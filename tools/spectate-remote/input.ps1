# The spectator remote's hands, run by remote.js: presses the game's own spectator keys and clicks, owns the remote's
# global hotkeys, and shows the bar over the game. It decides nothing: remote.js says what to press and what to show.
#
# Lines from remote.js on stdin:
#   key <id> <vk> <mods> <holdMs>   press a key in the game window (mods: 1 Ctrl, 2 Alt, 4 Shift)
#   click <id> <x> <y>              click a point of the game's 1920x1080 layout, scaled to its window
#   state <json>                    what the bar shows
#   quit
# Lines to remote.js on stdout:
#   ready | done <id> <ok|reason> | hotkey <name> | ui <action> [arg] | log <text>
#   (remote.js escapes everything outside ASCII, so the console's code page doesn't matter)
param([string]$Settings = '', [switch]$CompileOnly)
$ErrorActionPreference = 'Stop'

Add-Type -ReferencedAssemblies System.Windows.Forms, System.Drawing, System.Web.Extensions -TypeDefinition @'
using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

namespace SpecRemote
{
    public static class Native
    {
        [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public InputUnion u; }
        [StructLayout(LayoutKind.Explicit)] public struct InputUnion { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
        [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
        [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
        [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
        [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

        [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint n, INPUT[] inputs, int size);
        [DllImport("user32.dll")] public static extern uint MapVirtualKey(uint code, uint mapType);
        [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
        [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
        [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
        [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
        [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
        [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
        [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool attach);
        [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int vk);
        [DllImport("user32.dll")] public static extern bool RegisterHotKey(IntPtr h, int id, uint mods, uint vk);
        [DllImport("user32.dll")] public static extern bool UnregisterHotKey(IntPtr h, int id);
        [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr h, out RECT r);
        [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr h, ref POINT p);
        [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
        [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
    }

    // Input to the game window. Everything goes through SendInput, as if typed, so the game must be in front.
    public static class Game
    {
        const uint INPUT_MOUSE = 0, INPUT_KEYBOARD = 1;
        const uint KEYEVENTF_EXTENDEDKEY = 1, KEYEVENTF_KEYUP = 2;
        const uint MOUSEEVENTF_LEFTDOWN = 2, MOUSEEVENTF_LEFTUP = 4;
        const int REF_WIDTH = 1920, REF_HEIGHT = 1080;

        public static IntPtr Window()
        {
            foreach (Process p in Process.GetProcessesByName("AoE2DE_s"))
            {
                try { if (p.MainWindowHandle != IntPtr.Zero) return p.MainWindowHandle; } catch (Exception) { }
            }
            return IntPtr.Zero;
        }

        public static bool Focus(IntPtr h)
        {
            if (Native.GetForegroundWindow() == h) return true;
            if (Native.IsIconic(h)) Native.ShowWindow(h, 9);
            uint pid;
            uint front = Native.GetWindowThreadProcessId(Native.GetForegroundWindow(), out pid);
            uint me = Native.GetCurrentThreadId();
            bool attached = front != 0 && front != me && Native.AttachThreadInput(me, front, true);
            Native.SetForegroundWindow(h);
            Native.BringWindowToTop(h);
            if (attached) Native.AttachThreadInput(me, front, false);
            for (int i = 0; i < 30 && Native.GetForegroundWindow() != h; i++) Thread.Sleep(10);
            return Native.GetForegroundWindow() == h;
        }

        static bool Extended(ushort vk)
        {
            return (vk >= 0x21 && vk <= 0x28) || vk == 0x2D || vk == 0x2E || vk == 0x6F || vk == 0x90;
        }

        static Native.INPUT KeyInput(ushort vk, bool up)
        {
            Native.INPUT i = new Native.INPUT();
            i.type = INPUT_KEYBOARD;
            i.u.ki.wVk = vk;
            i.u.ki.wScan = (ushort)Native.MapVirtualKey(vk, 0);
            i.u.ki.dwFlags = (up ? KEYEVENTF_KEYUP : 0) | (Extended(vk) ? KEYEVENTF_EXTENDEDKEY : 0);
            return i;
        }

        static void Send(Native.INPUT input)
        {
            Native.SendInput(1, new Native.INPUT[] { input }, Marshal.SizeOf(typeof(Native.INPUT)));
        }

        // A hotkey's own Ctrl and Alt are still held when it fires, and would join the game key: wait for them
        static bool Held(int vk) { return (Native.GetAsyncKeyState(vk) & 0x8000) != 0; }
        static void WaitForModifiersUp(int maxMs)
        {
            for (int waited = 0; waited < maxMs; waited += 20)
            {
                if (!Held(0x10) && !Held(0x11) && !Held(0x12) && !Held(0x5B) && !Held(0x5C)) return;
                Thread.Sleep(20);
            }
        }

        public static string Press(ushort vk, int mods, int holdMs)
        {
            IntPtr h = Window();
            if (h == IntPtr.Zero) return "no-window";
            WaitForModifiersUp(1500);
            if (!Focus(h)) return "no-focus";
            List<ushort> held = new List<ushort>();
            if ((mods & 1) != 0) held.Add(0x11);
            if ((mods & 2) != 0) held.Add(0x12);
            if ((mods & 4) != 0) held.Add(0x10);
            foreach (ushort m in held) { Send(KeyInput(m, false)); Thread.Sleep(20); }
            Send(KeyInput(vk, false));
            Thread.Sleep(Math.Max(10, holdMs));
            Send(KeyInput(vk, true));
            Thread.Sleep(20);
            for (int i = held.Count - 1; i >= 0; i--) { Send(KeyInput(held[i], true)); Thread.Sleep(10); }
            return "ok";
        }

        public static string Click(double x, double y)
        {
            IntPtr h = Window();
            if (h == IntPtr.Zero) return "no-window";
            WaitForModifiersUp(1500);
            if (!Focus(h)) return "no-focus";
            Native.RECT r;
            Native.GetClientRect(h, out r);
            Native.POINT p = new Native.POINT();
            p.X = (int)Math.Round(x * (r.Right - r.Left) / REF_WIDTH);
            p.Y = (int)Math.Round(y * (r.Bottom - r.Top) / REF_HEIGHT);
            Native.ClientToScreen(h, ref p);
            Native.POINT before;
            Native.GetCursorPos(out before);
            Native.SetCursorPos(p.X, p.Y);
            Thread.Sleep(60);
            Native.INPUT down = new Native.INPUT(); down.type = INPUT_MOUSE; down.u.mi.dwFlags = MOUSEEVENTF_LEFTDOWN;
            Native.INPUT up = new Native.INPUT(); up.type = INPUT_MOUSE; up.u.mi.dwFlags = MOUSEEVENTF_LEFTUP;
            Send(down);
            Thread.Sleep(60);
            Send(up);
            Thread.Sleep(60);
            Native.SetCursorPos(before.X, before.Y);
            return "ok";
        }
    }

    // The bar over the game. It never takes the keyboard from the game: clicking it leaves the game in front
    public class Bar : Form
    {
        const int WM_HOTKEY = 0x0312, WM_MOUSEACTIVATE = 0x21, MA_NOACTIVATE = 3;
        static readonly string[] HotkeyNames = { "live", "jump", "forward", "toggle" };
        static readonly uint[] HotkeyKeys = { 0x4C, 0x4A, 0xDD, 0x53 };   // L, J, ], S with Ctrl+Alt

        readonly Label status = new Label();
        readonly Timeline timeline = new Timeline();
        readonly FlowLayoutPanel buttons = new FlowLayoutPanel();
        readonly FlowLayoutPanel players = new FlowLayoutPanel();
        readonly string settingsFile;
        readonly ToolTip tips = new ToolTip();
        string playersKey = "";
        Point dragFrom;
        bool dragging;

        public Bar(string settingsFile)
        {
            this.settingsFile = settingsFile;
            Text = "AoE2 spectator remote";
            FormBorderStyle = FormBorderStyle.None;
            ShowInTaskbar = false;
            TopMost = true;
            StartPosition = FormStartPosition.Manual;
            BackColor = Color.FromArgb(18, 22, 30);
            ForeColor = Color.FromArgb(230, 233, 240);
            Opacity = 0.9;
            Font = new Font("Segoe UI", 9f);
            Width = 980;
            Padding = new Padding(8, 6, 8, 6);

            status.Dock = DockStyle.Top;
            status.Height = 22;
            status.TextAlign = ContentAlignment.MiddleLeft;
            status.Text = "Starting...";
            status.Cursor = Cursors.SizeAll;
            status.MouseDown += (s, e) => { dragging = true; dragFrom = e.Location; };
            status.MouseMove += (s, e) => { if (dragging) Location = new Point(Left + e.X - dragFrom.X, Top + e.Y - dragFrom.Y); };
            status.MouseUp += (s, e) => { dragging = false; SavePosition(); };

            timeline.Dock = DockStyle.Top;
            timeline.Height = 28;
            timeline.Seek += ms => Host.Out("ui seek " + ms.ToString(CultureInfo.InvariantCulture));
            timeline.GoLive += () => Host.Out("ui live");

            buttons.Dock = DockStyle.Top;
            buttons.Height = 30;
            buttons.WrapContents = false;
            players.Dock = DockStyle.Top;
            players.Height = 30;
            players.WrapContents = false;

            AddButton(buttons, "Pause", "pause", "Pause or play (the game's F3)");
            AddButton(buttons, "Slower", "slower", "Replay speed down");
            AddButton(buttons, "Faster", "faster", "Replay speed up");
            AddButton(buttons, "Normal", "normal", "Normal replay speed");
            AddButton(buttons, "+1 min", "forward", "Forward a minute (Ctrl+Alt+])");
            AddButton(buttons, "Go to...", "jump", "Go to a time (Ctrl+Alt+J)");
            Button live = AddButton(buttons, "GO LIVE", "live", "Fast-forward to the newest moment the game has, then play on (Ctrl+Alt+L)");
            live.BackColor = Color.FromArgb(198, 40, 40);
            AddButton(buttons, "Stop", "cancel", "Stop going live or to a time");
            AddButton(buttons, "Fog", "fog", "Fog of war on or off");
            AddButton(buttons, "View lock", "lock", "Follow what the recording's camera follows");
            AddButton(buttons, "All visible", "allvisible", "Show every player's view, or only the watched player's");
            AddButton(buttons, "Hide", "hide", "Hide this bar (Ctrl+Alt+S brings it back)");
            AddButton(buttons, "Quit", "quit", "Close the remote");

            Controls.Add(players);
            Controls.Add(buttons);
            Controls.Add(timeline);
            Controls.Add(status);
            Height = Padding.Vertical + status.Height + timeline.Height + buttons.Height + players.Height + 4;
            LoadPosition();
        }

        Button AddButton(Control parent, string text, string action, string tip)
        {
            Button b = new Button();
            b.Text = text;
            b.AutoSize = true;
            b.AutoSizeMode = AutoSizeMode.GrowAndShrink;
            b.FlatStyle = FlatStyle.Flat;
            b.FlatAppearance.BorderColor = Color.FromArgb(80, 88, 104);
            b.BackColor = Color.FromArgb(34, 40, 52);
            b.ForeColor = ForeColor;
            b.Margin = new Padding(0, 0, 4, 0);
            b.Padding = new Padding(4, 0, 4, 0);
            b.Height = 26;
            b.TabStop = false;
            b.Click += (s, e) =>
            {
                if (action == "hide") Hide();
                if (action == "quit") Close();
                else if (action == "jump") JumpBox.Open();
                else Host.Out("ui " + action);
            };
            tips.SetToolTip(b, tip);
            parent.Controls.Add(b);
            return b;
        }

        protected override bool ShowWithoutActivation { get { return true; } }

        protected override CreateParams CreateParams
        {
            get
            {
                CreateParams cp = base.CreateParams;
                cp.ExStyle |= 0x08000000 | 0x80 | 0x8;  // no activate, tool window, topmost
                return cp;
            }
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            for (int i = 0; i < HotkeyNames.Length; i++)
            {
                if (!Native.RegisterHotKey(Handle, i + 1, 0x2 | 0x1 | 0x4000, HotkeyKeys[i]))
                    Host.Out("log hotkey Ctrl+Alt+" + HotkeyNames[i] + " is taken by another program");
            }
        }

        protected override void OnFormClosed(FormClosedEventArgs e)
        {
            for (int i = 0; i < HotkeyNames.Length; i++) Native.UnregisterHotKey(Handle, i + 1);
            base.OnFormClosed(e);
        }

        protected override void WndProc(ref Message m)
        {
            if (m.Msg == WM_MOUSEACTIVATE) { m.Result = (IntPtr)MA_NOACTIVATE; return; }
            if (m.Msg == WM_HOTKEY)
            {
                int i = m.WParam.ToInt32() - 1;
                if (i >= 0 && i < HotkeyNames.Length)
                {
                    if (HotkeyNames[i] == "toggle") { if (Visible) Hide(); else Show(); }
                    else if (HotkeyNames[i] == "jump") JumpBox.Open();
                    else Host.Out("hotkey " + HotkeyNames[i]);
                }
                return;
            }
            base.WndProc(ref m);
        }

        public void ShowState(Dictionary<string, object> s)
        {
            status.Text = Str(s, "status");
            status.ForeColor = Str(s, "locked").Length > 0 ? Color.FromArgb(255, 183, 77) : ForeColor;
            timeline.Set(Num(s, "time"), Num(s, "scale"), Num(s, "live"), Str(s, "busy"));
            object list;
            if (!s.TryGetValue("players", out list) || !(list is ArrayList)) return;
            StringBuilder key = new StringBuilder();
            foreach (object o in (ArrayList)list) { Dictionary<string, object> p = o as Dictionary<string, object>; if (p != null) key.Append(Str(p, "n")).Append(Str(p, "name")).Append(Str(p, "color")).Append('|'); }
            if (key.ToString() == playersKey) return;
            playersKey = key.ToString();
            players.Controls.Clear();
            Label watch = new Label();
            watch.Text = "Watch:";
            watch.AutoSize = true;
            watch.Margin = new Padding(0, 6, 4, 0);
            players.Controls.Add(watch);
            foreach (object o in (ArrayList)list)
            {
                Dictionary<string, object> p = o as Dictionary<string, object>;
                if (p == null) continue;
                string n = Str(p, "n");
                Button b = AddButton(players, n == "0" ? "Gaia" : n + " " + Str(p, "name"), "watch " + n, n == "0" ? "Watch Gaia" : "Watch player " + n);
                try { b.FlatAppearance.BorderColor = ColorTranslator.FromHtml(Str(p, "color")); b.FlatAppearance.BorderSize = 2; } catch (Exception) { }
            }
        }

        static string Str(Dictionary<string, object> d, string k)
        {
            object v;
            return d.TryGetValue(k, out v) && v != null ? Convert.ToString(v, CultureInfo.InvariantCulture) : "";
        }

        static double Num(Dictionary<string, object> d, string k)
        {
            object v;
            if (!d.TryGetValue(k, out v) || v == null) return -1;
            try { return Convert.ToDouble(v, CultureInfo.InvariantCulture); } catch (Exception) { return -1; }
        }

        void LoadPosition()
        {
            Rectangle screen = Screen.PrimaryScreen.WorkingArea;
            Location = new Point(screen.Left + (screen.Width - Width) / 2, screen.Top + 70);
            try
            {
                string[] xy = File.ReadAllText(settingsFile).Trim().Split(',');
                Point p = new Point(int.Parse(xy[0], CultureInfo.InvariantCulture), int.Parse(xy[1], CultureInfo.InvariantCulture));
                foreach (Screen sc in Screen.AllScreens) if (sc.WorkingArea.Contains(p)) { Location = p; break; }
            }
            catch (Exception) { }
        }

        void SavePosition()
        {
            if (settingsFile.Length == 0) return;
            try { File.WriteAllText(settingsFile, Left.ToString(CultureInfo.InvariantCulture) + "," + Top.ToString(CultureInfo.InvariantCulture)); } catch (Exception) { }
        }
    }

    // Where to go, typed: the one window here that takes the keyboard, for as long as it's open; the game gets it back
    public class JumpBox : Form
    {
        static JumpBox open;
        readonly TextBox box = new TextBox();
        bool sent;

        public static void Open()
        {
            if (open != null && !open.IsDisposed) { open.Activate(); return; }
            open = new JumpBox();
            open.Show();
            Native.SetForegroundWindow(open.Handle);
            open.Activate();
            open.box.Focus();
        }

        JumpBox()
        {
            Text = "Go to a time";
            FormBorderStyle = FormBorderStyle.FixedToolWindow;
            TopMost = true;
            ShowInTaskbar = false;
            StartPosition = FormStartPosition.CenterScreen;
            BackColor = Color.FromArgb(18, 22, 30);
            ForeColor = Color.FromArgb(230, 233, 240);
            Font = new Font("Segoe UI", 10f);
            ClientSize = new Size(340, 88);
            Label hint = new Label();
            hint.Text = "Game time: 12:30, 1:02:03, or minutes (25). Enter to go, Esc to cancel.";
            hint.SetBounds(10, 8, 320, 36);
            box.SetBounds(10, 48, 320, 28);
            box.BackColor = Color.FromArgb(34, 40, 52);
            box.ForeColor = ForeColor;
            box.KeyDown += (s, e) =>
            {
                if (e.KeyCode == Keys.Enter) { e.SuppressKeyPress = true; sent = true; Host.Out("ui goto " + box.Text.Trim()); Close(); }
                else if (e.KeyCode == Keys.Escape) { e.SuppressKeyPress = true; Close(); }
            };
            Controls.Add(hint);
            Controls.Add(box);
            Deactivate += (s, e) => { if (!sent) Close(); };
        }

        protected override void OnFormClosed(FormClosedEventArgs e)
        {
            base.OnFormClosed(e);
            open = null;
            IntPtr h = Game.Window();
            if (h != IntPtr.Zero) Game.Focus(h);
        }
    }

    // The game from its start to the newest moment known: where the view is, where live is; click to go there
    public class Timeline : Control
    {
        double time = -1, scale = -1, live = -1;
        string busy = "";
        int hoverX = -1;
        public event Action<long> Seek;
        public event Action GoLive;

        // A click this close to the live mark, or past it, goes live. Live moves on while the view catches up, so a
        // point a little short of the mark would stop the trip minutes behind live, at normal speed.
        public const int LiveZonePx = 40;

        static int LiveX(int width, double live, double scale)
        {
            return 1 + (int)(Math.Min(1, live / scale) * (width - 2));
        }

        public static bool InLiveZone(int x, int width, double live, double scale)
        {
            if (live <= 0 || scale <= 0) return false;
            return x >= LiveX(width, live, scale) - LiveZonePx;
        }

        public Timeline()
        {
            DoubleBuffered = true;
            Cursor = Cursors.Hand;
            ForeColor = Color.FromArgb(230, 233, 240);
        }

        public void Set(double t, double s, double l, string b)
        {
            time = t; scale = s; live = l; busy = b ?? "";
            Invalidate();
        }

        double TimeAt(int x)
        {
            int w = Math.Max(1, Width - 2);
            return Math.Max(0, Math.Min(1, (x - 1) / (double)w)) * scale;
        }

        static string Clock(double ms)
        {
            long s = (long)Math.Max(0, Math.Floor(ms / 1000));
            return s >= 3600 ? string.Format("{0}:{1:00}:{2:00}", s / 3600, s / 60 % 60, s % 60) : string.Format("{0}:{1:00}", s / 60, s % 60);
        }

        protected override void OnMouseMove(MouseEventArgs e) { hoverX = e.X; Invalidate(); }
        protected override void OnMouseLeave(EventArgs e) { hoverX = -1; Invalidate(); }
        protected override void OnMouseClick(MouseEventArgs e)
        {
            if (scale <= 0) return;
            if (InLiveZone(e.X, Width, live, scale)) { if (GoLive != null) GoLive(); }
            else if (Seek != null) Seek((long)TimeAt(e.X));
        }

        // Top 13 px: the time under the pointer; below it the bar (y 17-22) and the thumb
        protected override void OnPaint(PaintEventArgs e)
        {
            Graphics g = e.Graphics;
            g.Clear(Parent != null ? Parent.BackColor : Color.Black);
            g.SmoothingMode = System.Drawing.Drawing2D.SmoothingMode.AntiAlias;
            const int y = 17, h = 6;
            int w = Width - 2;
            using (Brush b = new SolidBrush(Color.FromArgb(52, 58, 72))) g.FillRectangle(b, 1, y, w, h);
            if (scale <= 0) return;
            if (live > 0)
            {
                int lx = 1 + (int)(Math.Min(1, live / scale) * w);
                using (Brush b = new SolidBrush(Color.FromArgb(90, 198, 40, 40))) g.FillRectangle(b, 1, y, lx - 1, h);
                using (Pen p = new Pen(Color.FromArgb(198, 40, 40), 2)) g.DrawLine(p, lx, y - 4, lx, y + h + 4);
            }
            if (time >= 0)
            {
                int tx = 1 + (int)(Math.Min(1, time / scale) * w);
                using (Brush b = new SolidBrush(Color.FromArgb(212, 175, 55))) { g.FillRectangle(b, 1, y, tx - 1, h); g.FillEllipse(b, tx - 5, y - 2, 10, 10); }
            }
            if (hoverX >= 0)
            {
                bool toLive = InLiveZone(hoverX, Width, live, scale);
                if (toLive)
                {
                    int zx = Math.Max(1, LiveX(Width, live, scale) - LiveZonePx);
                    using (Brush b = new SolidBrush(Color.FromArgb(150, 235, 70, 70))) g.FillRectangle(b, zx, y - 2, w + 1 - zx, h + 4);
                }
                string label = toLive ? "GO LIVE" : Clock(TimeAt(hoverX));
                SizeF size = g.MeasureString(label, Font);
                float x = Math.Max(0, Math.Min(Width - size.Width, hoverX - size.Width / 2));
                using (Brush b = new SolidBrush(toLive ? Color.FromArgb(255, 140, 140) : ForeColor)) g.DrawString(label, Font, b, x, -2);
                using (Pen p = new Pen(Color.FromArgb(160, 230, 233, 240))) g.DrawLine(p, hoverX, y - 3, hoverX, y + h + 3);
            }
        }
    }

    public static class Host
    {
        static readonly object writeLock = new object();
        static Bar bar;
        static readonly JavaScriptSerializer json = new JavaScriptSerializer();

        public static void Out(string line)
        {
            lock (writeLock) { Console.Out.WriteLine(line.Replace('\n', ' ').Replace('\r', ' ')); Console.Out.Flush(); }
        }

        static void OnUi(Action a)
        {
            if (bar == null || bar.IsDisposed) return;
            try { bar.BeginInvoke(a); } catch (Exception) { }
        }

        // Commands are run one at a time, in order, on this thread; the bar keeps its own thread
        static void ReadCommands()
        {
            string line;
            while ((line = Console.In.ReadLine()) != null)
            {
                string[] w = line.Split(new char[] { ' ' }, 3);
                try
                {
                    if (w[0] == "quit") break;
                    if (w[0] == "state" && w.Length > 1)
                    {
                        Dictionary<string, object> s = json.Deserialize<Dictionary<string, object>>(line.Substring(6));
                        OnUi(() => bar.ShowState(s));
                    }
                    else if (w[0] == "key")
                    {
                        string[] a = line.Split(' ');
                        Out("done " + a[1] + " " + Game.Press(ushort.Parse(a[2], CultureInfo.InvariantCulture), int.Parse(a[3], CultureInfo.InvariantCulture), int.Parse(a[4], CultureInfo.InvariantCulture)));
                    }
                    else if (w[0] == "click")
                    {
                        string[] a = line.Split(' ');
                        Out("done " + a[1] + " " + Game.Click(double.Parse(a[2], CultureInfo.InvariantCulture), double.Parse(a[3], CultureInfo.InvariantCulture)));
                    }
                    else if (w[0] == "show") OnUi(() => bar.Show());
                }
                catch (Exception e)
                {
                    Out("log bad command: " + e.Message);
                    if (w[0] == "key" || w[0] == "click") { string[] a = line.Split(' '); if (a.Length > 1) Out("done " + a[1] + " error"); }
                }
            }
            OnUi(() => bar.Close());
        }

        public static void Run(string settingsFile)
        {
            Application.EnableVisualStyles();
            bar = new Bar(settingsFile);
            bar.HandleCreated += (s, e) => Out("ready");
            Thread reader = new Thread(ReadCommands);
            reader.IsBackground = true;
            bar.Shown += (s, e) => reader.Start();
            Application.Run(bar);
        }
    }
}
'@

if ($CompileOnly) { 'compiled'; exit 0 }
[SpecRemote.Host]::Run($Settings)
