param(
    [string]$InterfaceAlias = 'Wi-Fi',
    [string]$ProfileName = 'MeshNetwork',
    [switch]$CheckOnly
)
$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;

public sealed class RootWifi : IDisposable {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct Connection {
        public int Mode;
        public string Profile;
        public IntPtr Ssid, DesiredBssids;
        public int BssType, Flags;
    }

    [DllImport("wlanapi.dll")]
    private static extern int WlanOpenHandle(int version, IntPtr reserved, out int negotiated, out IntPtr handle);
    [DllImport("wlanapi.dll")]
    private static extern int WlanConnect(IntPtr handle, ref Guid adapter, ref Connection connection, IntPtr reserved);
    [DllImport("wlanapi.dll")]
    private static extern int WlanCloseHandle(IntPtr handle, IntPtr reserved);

    private IntPtr handle;
    public RootWifi() {
        int negotiated;
        Check(WlanOpenHandle(2, IntPtr.Zero, out negotiated, out handle));
    }

    public void Connect(Guid adapter, string profile) {
        // DOT11_BSSID_LIST with one entry and two bytes of trailing alignment.
        byte[] list = { 0x80, 1, 20, 0, 1, 0, 0, 0, 1, 0, 0, 0,
                        0x54, 0x44, 0x33, 0x22, 0x11, 0x01, 0, 0 };
        IntPtr buffer = Marshal.AllocHGlobal(list.Length);
        try {
            Marshal.Copy(list, 0, buffer, list.Length);
            var connection = new Connection { Profile = profile, DesiredBssids = buffer, BssType = 1 };
            Check(WlanConnect(handle, ref adapter, ref connection, IntPtr.Zero));
        } finally {
            Marshal.FreeHGlobal(buffer);
        }
    }

    public void Dispose() {
        WlanCloseHandle(handle, IntPtr.Zero);
    }

    private static void Check(int error) {
        if (error != 0) throw new Win32Exception(error);
    }
}
'@

if ($CheckOnly) { return }

function Get-CurrentBssid {
    $lines = & netsh.exe wlan show interfaces 2>&1
    if ($LASTEXITCODE) { throw "Cannot read Wi-Fi connection details. Check Windows Location permissions. $lines" }
    $selected = $false
    foreach ($line in $lines) {
        if ($line -match '^\s*GUID\s*:\s*(\S+)') {
            $selected = [guid]$Matches[1] -eq $adapterGuid
        } elseif ($selected -and $line -match '^\s*(?:AP )?BSSID\s*:\s*([0-9a-f:]{17})\s*$') {
            return $Matches[1]
        }
    }
}

$adapterGuid = [guid](Get-NetAdapter -Name $InterfaceAlias).InterfaceGuid
$rootBssid = '54:44:33:22:11:01'
if ((Get-CurrentBssid) -ne $rootBssid) {
    $wifi = [RootWifi]::new()
    try {
        try { $wifi.Connect($adapterGuid, $ProfileName) }
        catch { throw "Could not request Root 01 using saved profile '$ProfileName'. Join MeshNetwork once to save its profile. $($_.Exception.Message)" }
        $deadline = (Get-Date).AddSeconds(20)
        do {
            Start-Sleep -Milliseconds 500
            $actual = Get-CurrentBssid
        } until ($actual -eq $rootBssid -or (Get-Date) -ge $deadline)
        if ($actual -ne $rootBssid) {
            throw "Windows did not join Root 01 ($rootBssid). Current BSSID: $actual. Check that Root 01 is powered and idle."
        }
    } finally { $wifi.Dispose() }
}
Write-Output "Connected to Root 01 ($rootBssid). Use 10.17.1.1 in Root Control."
