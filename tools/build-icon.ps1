<#
.SYNOPSIS
  Builds RiftCapture.ico (multi-size Windows icon) using PowerShell + System.Drawing.

.DESCRIPTION
  Renders a dark navy/purple rounded tile with a gold rim, a glowing rift and
  a gold "R". Each size is drawn as vectors so small icons stay crisp.
  Sizes 16-128 are stored as 32-bit DIBs; 256 is stored as PNG (Vista+).
  The drawing routine is compiled once with Add-Type for speed.

.PARAMETER OutputPath
  Where to write the .ico (default: ..\RiftCapture.ico, next to this script).

.PARAMETER PreviewPath
  Optional path for a PNG contact sheet of all sizes (for inspection).
#>
param(
  [string]$OutputPath = (Join-Path (Split-Path -Parent $PSScriptRoot) 'RiftCapture.ico'),
  [string]$PreviewPath = ''
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

$source = @'
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Drawing.Text;
using System.IO;
using System.Runtime.InteropServices;

public static class RiftIconBuilder
{
    public static string Build(string outputPath, string previewPath)
    {
        int[] sizes = new int[] { 16, 24, 32, 48, 64, 128, 256 };
        List<KeyValuePair<int, byte[]>> entries = new List<KeyValuePair<int, byte[]>>();
        List<Bitmap> bitmaps = new List<Bitmap>();
        foreach (int size in sizes)
        {
            Bitmap bmp = Render(size);
            bitmaps.Add(bmp);
            byte[] bytes;
            if (size >= 256)
            {
                using (MemoryStream ms = new MemoryStream())
                {
                    bmp.Save(ms, ImageFormat.Png);
                    bytes = ms.ToArray();
                }
            }
            else
            {
                bytes = ToDib(bmp);
            }
            entries.Add(new KeyValuePair<int, byte[]>(size, bytes));
        }

        string dir = Path.GetDirectoryName(Path.GetFullPath(outputPath));
        if (!string.IsNullOrEmpty(dir) && !Directory.Exists(dir)) Directory.CreateDirectory(dir);
        using (FileStream fs = new FileStream(outputPath, FileMode.Create, FileAccess.Write))
        using (BinaryWriter bw = new BinaryWriter(fs))
        {
            bw.Write((ushort)0);              // reserved
            bw.Write((ushort)1);              // type: icon
            bw.Write((ushort)entries.Count);
            int offset = 6 + 16 * entries.Count;
            foreach (KeyValuePair<int, byte[]> e in entries)
            {
                byte dim = e.Key >= 256 ? (byte)0 : (byte)e.Key;
                bw.Write(dim);                // width
                bw.Write(dim);                // height
                bw.Write((byte)0);            // color count
                bw.Write((byte)0);            // reserved
                bw.Write((ushort)1);          // planes
                bw.Write((ushort)32);         // bit count
                bw.Write((uint)e.Value.Length);
                bw.Write((uint)offset);
                offset += e.Value.Length;
            }
            foreach (KeyValuePair<int, byte[]> e in entries) bw.Write(e.Value);
        }

        if (!string.IsNullOrEmpty(previewPath)) SavePreview(previewPath, sizes, bitmaps);
        foreach (Bitmap b in bitmaps) b.Dispose();
        string sizeList = string.Join(", ", Array.ConvertAll(sizes, delegate(int v) { return v.ToString(); }));
        return "Wrote " + outputPath + " (" + new FileInfo(outputPath).Length + " bytes, sizes: " + sizeList + ")";
    }

    static GraphicsPath Rounded(RectangleF r, float radius)
    {
        GraphicsPath p = new GraphicsPath();
        float d = radius * 2f;
        p.AddArc(r.X, r.Y, d, d, 180, 90);
        p.AddArc(r.Right - d, r.Y, d, d, 270, 90);
        p.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
        p.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
        p.CloseFigure();
        return p;
    }

    static Bitmap Render(int size)
    {
        float s = size;
        Bitmap bmp = new Bitmap(size, size, PixelFormat.Format32bppArgb);
        using (Graphics g = Graphics.FromImage(bmp))
        {
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.InterpolationMode = InterpolationMode.HighQualityBicubic;
            g.PixelOffsetMode = PixelOffsetMode.HighQuality;
            g.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
            g.Clear(Color.Transparent);

            float pad = Math.Max(1.0f, s * 0.035f);
            float x = pad, y = pad;
            float w = s - 2f * pad, h = s - 2f * pad;
            float radius = s * 0.20f;

            using (GraphicsPath tile = Rounded(new RectangleF(x, y, w, h), radius))
            {
                // Background: deep purple (top-left) -> hextech navy (bottom-right).
                using (LinearGradientBrush bg = new LinearGradientBrush(
                    new PointF(x, y), new PointF(x + w, y + h),
                    Color.FromArgb(74, 38, 130), Color.FromArgb(7, 16, 32)))
                {
                    ColorBlend blend = new ColorBlend(3);
                    blend.Colors = new Color[] {
                        Color.FromArgb(92, 46, 156),
                        Color.FromArgb(23, 32, 74),
                        Color.FromArgb(6, 13, 28)
                    };
                    blend.Positions = new float[] { 0f, 0.48f, 1f };
                    bg.InterpolationColors = blend;
                    g.FillPath(bg, tile);
                }

                // Soft violet sheen from the top-left, clipped to the tile.
                GraphicsState st = g.Save();
                g.SetClip(tile);
                RectangleF sheenRect = new RectangleF(x - w * 0.15f, y - h * 0.55f, w * 1.15f, h * 0.95f);
                using (LinearGradientBrush sheen = new LinearGradientBrush(
                    sheenRect,
                    Color.FromArgb(95, 158, 100, 255),
                    Color.FromArgb(0, 158, 100, 255),
                    65f))
                {
                    g.FillEllipse(sheen, sheenRect);
                }
                g.Restore(st);

                // The Rift: a jagged glowing crack crossing behind the letter.
                PointF[] rift = new PointF[] {
                    new PointF(x + w * 0.92f, y + h * 0.04f),
                    new PointF(x + w * 0.66f, y + h * 0.36f),
                    new PointF(x + w * 0.74f, y + h * 0.44f),
                    new PointF(x + w * 0.42f, y + h * 0.66f),
                    new PointF(x + w * 0.46f, y + h * 0.74f),
                    new PointF(x + w * 0.06f, y + h * 0.98f)
                };
                if (size >= 24)
                {
                    using (Pen halo = new Pen(Color.FromArgb(95, 198, 92, 255), Math.Max(1.2f, s * 0.085f)))
                    {
                        halo.LineJoin = LineJoin.Round;
                        g.DrawLines(halo, rift);
                    }
                    using (Pen core = new Pen(Color.FromArgb(210, 236, 196, 255), Math.Max(0.7f, s * 0.024f)))
                    {
                        core.LineJoin = LineJoin.Round;
                        g.DrawLines(core, rift);
                    }
                }
                else
                {
                    using (Pen accent = new Pen(Color.FromArgb(110, 200, 120, 255), 1.2f))
                    {
                        g.DrawLine(accent, x + w * 0.84f, y + h * 0.14f, x + w * 0.18f, y + h * 0.86f);
                    }
                }

                // Gold rim.
                float rimWidth = Math.Max(1.0f, s * 0.055f);
                using (Pen rim = new Pen(Color.FromArgb(200, 170, 110), rimWidth))
                {
                    rim.Alignment = PenAlignment.Inset;
                    g.DrawPath(rim, tile);
                }
                if (size >= 32)
                {
                    float innerPad = rimWidth * 1.9f;
                    using (GraphicsPath inner = Rounded(new RectangleF(x + innerPad, y + innerPad, w - 2f * innerPad, h - 2f * innerPad), radius * 0.74f))
                    using (Pen innerPen = new Pen(Color.FromArgb(85, 240, 230, 210), Math.Max(0.6f, s * 0.011f)))
                    {
                        g.DrawPath(innerPen, inner);
                    }
                }
            }

            // Gold serif "R".
            float fontPx = size <= 16 ? s * 0.80f : s * 0.74f;
            using (FontFamily family = new FontFamily("Georgia"))
            using (GraphicsPath gp = new GraphicsPath())
            using (StringFormat sf = new StringFormat())
            using (Font font = new Font(family, fontPx, FontStyle.Bold, GraphicsUnit.Pixel))
            {
                gp.AddString("R", family, (int)FontStyle.Bold, fontPx, new PointF(0, 0), sf);
                RectangleF bounds = gp.GetBounds();
                float targetCx = x + w * 0.5f;
                float targetCy = y + h * 0.5f + s * 0.005f;
                float dx = targetCx - (bounds.X + bounds.Width / 2f);
                float dy = targetCy - (bounds.Y + bounds.Height / 2f);
                using (Matrix m = new Matrix())
                {
                    m.Translate(dx, dy);
                    gp.Transform(m);
                }
                if (size >= 32)
                {
                    using (Matrix sm = new Matrix())
                    using (GraphicsPath shadow = (GraphicsPath)gp.Clone())
                    using (SolidBrush sb = new SolidBrush(Color.FromArgb(150, 3, 7, 16)))
                    {
                        sm.Translate(s * 0.022f, s * 0.032f);
                        shadow.Transform(sm);
                        g.FillPath(sb, shadow);
                    }
                }
                using (LinearGradientBrush gold = new LinearGradientBrush(
                    new PointF(x, y + h * 0.12f), new PointF(x, y + h * 0.88f),
                    Color.FromArgb(255, 238, 190), Color.FromArgb(176, 122, 48)))
                {
                    ColorBlend gb = new ColorBlend(4);
                    gb.Colors = new Color[] {
                        Color.FromArgb(255, 243, 205),
                        Color.FromArgb(243, 207, 128),
                        Color.FromArgb(205, 155, 74),
                        Color.FromArgb(150, 98, 34)
                    };
                    gb.Positions = new float[] { 0f, 0.38f, 0.72f, 1f };
                    gold.InterpolationColors = gb;
                    g.FillPath(gold, gp);
                }
                using (Pen edge = new Pen(Color.FromArgb(120, 45, 25, 12), Math.Max(0.7f, s * 0.018f)))
                {
                    g.DrawPath(edge, gp);
                }
            }
        }
        return bmp;
    }

    static byte[] ToDib(Bitmap bmp)
    {
        int w = bmp.Width, h = bmp.Height;
        BitmapData data = bmp.LockBits(new Rectangle(0, 0, w, h), ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
        int stride = data.Stride;
        byte[] raw = new byte[stride * h];
        try { Marshal.Copy(data.Scan0, raw, 0, raw.Length); }
        finally { bmp.UnlockBits(data); }

        int andRow = ((w + 31) / 32) * 4;
        int andSize = andRow * h;
        using (MemoryStream ms = new MemoryStream())
        using (BinaryWriter bw = new BinaryWriter(ms))
        {
            bw.Write((uint)40);                    // BITMAPINFOHEADER
            bw.Write((int)w);
            bw.Write((int)(h * 2));
            bw.Write((ushort)1);
            bw.Write((ushort)32);
            bw.Write((uint)0);                     // BI_RGB
            bw.Write((uint)(w * h * 4 + andSize));
            bw.Write((int)0); bw.Write((int)0);
            bw.Write((uint)0); bw.Write((uint)0);
            for (int row = h - 1; row >= 0; row--) bw.Write(raw, row * stride, w * 4);
            if (andSize > 0) bw.Write(new byte[andSize]);
            bw.Flush();
            return ms.ToArray();
        }
    }

    static void SavePreview(string path, int[] sizes, List<Bitmap> bitmaps)
    {
        int scale = 2;
        int sum = 0;
        foreach (int sz in sizes) sum += Math.Max(sz * scale, 256) + 16;
        int sheetW = 16 + sum;
        int sheetH = 256 * scale + 48;
        using (Bitmap sheet = new Bitmap(sheetW, sheetH))
        using (Graphics sg = Graphics.FromImage(sheet))
        {
            sg.Clear(Color.FromArgb(22, 26, 36));
            sg.InterpolationMode = InterpolationMode.NearestNeighbor;
            sg.PixelOffsetMode = PixelOffsetMode.Half;
            int cx = 16;
            for (int i = 0; i < sizes.Length; i++)
            {
                Bitmap b = bitmaps[i];
                int sz = sizes[i];
                if (sz <= 48)
                {
                    int draw = sz * scale;
                    sg.DrawImage(b, new Rectangle(cx, 16, draw, draw), new Rectangle(0, 0, sz, sz), GraphicsUnit.Pixel);
                    cx += draw + 16;
                }
                else
                {
                    sg.DrawImage(b, new Rectangle(cx, 16, sz, sz), new Rectangle(0, 0, sz, sz), GraphicsUnit.Pixel);
                    cx += sz + 16;
                }
            }
            sheet.Save(path, ImageFormat.Png);
        }
    }
}
'@

if (-not ('RiftIconBuilder' -as [type])) {
  Add-Type -TypeDefinition $source -ReferencedAssemblies 'System.Drawing'
}
$message = [RiftIconBuilder]::Build($OutputPath, $PreviewPath)
Write-Host $message
