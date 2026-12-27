@echo off&&cd /d %~dp0
REM Builds dual\AI-Toolkit-Dual.exe from Launcher.cs with the C# compiler that ships with Windows.
REM Shut AI-Toolkit down first: Windows can't replace the exe while it runs.
"%windir%\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /target:winexe /optimize+ /win32icon:launcher.ico /r:System.Management.dll /out:..\AI-Toolkit-Dual.exe Launcher.cs
if errorlevel 1 (echo BUILD FAILED) else (echo Built dual\AI-Toolkit-Dual.exe)
if not "%1"=="nopause" pause
