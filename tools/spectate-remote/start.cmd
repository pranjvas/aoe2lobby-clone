@echo off
rem AoE2 spectator remote: a bar over the game while you spectate. The bar's Quit button closes it.
cd /d "%~dp0"
start "AoE2 spectator remote" /min node remote.js %*
