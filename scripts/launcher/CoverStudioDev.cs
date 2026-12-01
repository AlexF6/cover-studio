// Lanzador mínimo: ejecuta scripts\dev.ps1 (pasa los argumentos, p. ej. -Wasapi).
// El .exe puede estar en la raíz del repo o en scripts\launcher.
using System;
using System.Diagnostics;
using System.IO;

static class CoverStudioDev
{
    static int Main(string[] args)
    {
        string dir = AppDomain.CurrentDomain.BaseDirectory;
        string script = null;
        for (var d = new DirectoryInfo(dir); d != null; d = d.Parent)
        {
            string candidate = Path.Combine(d.FullName, "scripts", "dev.ps1");
            if (File.Exists(candidate)) { script = candidate; break; }
        }
        if (script == null)
        {
            Console.Error.WriteLine("No encuentro scripts\\dev.ps1 junto a este ejecutable.");
            Console.Error.WriteLine("Pulsa una tecla para salir...");
            Console.ReadKey();
            return 1;
        }

        var psi = new ProcessStartInfo("powershell.exe",
            "-NoLogo -ExecutionPolicy Bypass -File \"" + script + "\" " + string.Join(" ", args))
        { UseShellExecute = false };
        using (var p = Process.Start(psi))
        {
            p.WaitForExit();
            if (p.ExitCode != 0)
            {
                Console.Error.WriteLine("\nTerminó con error (" + p.ExitCode + "). Pulsa una tecla para cerrar...");
                Console.ReadKey();
            }
            return p.ExitCode;
        }
    }
}
