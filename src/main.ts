import { Plugin } from "obsidian";

export default class TableStylePlugin extends Plugin {
  async onload(): Promise<void> {
    console.log("Ok Obsidian Plugin Table loaded");
  }

  onunload(): void {
    console.log("Ok Obsidian Plugin Table unloaded");
  }
}
