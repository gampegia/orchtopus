# Simulates what Windows does when the user clicks a toast: create the app's
# registered toast activator (COM LocalServer32) and call
# INotificationActivationCallback::Activate. This is not a real click: Windows
# also passes -ToastActivated on a cold start, COM passes -Embedding instead.
#   powershell -NoProfile -File activate.ps1 -Clsid <guid> -Aumid <id> -Arguments <launch string>
param(
  [Parameter(Mandatory)] [string] $Clsid,
  [Parameter(Mandatory)] [string] $Aumid,
  [string] $Arguments = ''
)
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
namespace Spike {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct NOTIFICATION_USER_INPUT_DATA {
    [MarshalAs(UnmanagedType.LPWStr)] public string Key;
    [MarshalAs(UnmanagedType.LPWStr)] public string Value;
  }
  [ComImport, Guid("53E31837-6600-4A81-9395-75CFFE746F94"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface INotificationActivationCallback {
    void Activate([MarshalAs(UnmanagedType.LPWStr)] string appUserModelId,
                  [MarshalAs(UnmanagedType.LPWStr)] string invokedArgs,
                  [In, MarshalAs(UnmanagedType.LPArray, SizeParamIndex = 3)] NOTIFICATION_USER_INPUT_DATA[] data,
                  uint count);
  }
  public static class Activator2 {
    public static void Run(string clsid, string aumid, string args) {
      Type t = Type.GetTypeFromCLSID(new Guid(clsid));
      object o = Activator.CreateInstance(t);
      ((INotificationActivationCallback)o).Activate(aumid, args, new NOTIFICATION_USER_INPUT_DATA[0], 0);
    }
  }
}
'@
try {
  [Spike.Activator2]::Run($Clsid, $Aumid, $Arguments)
  'activate: ok'
} catch {
  "activate: error $($_.Exception.Message)"
}
