# Quick task

[User guide](../DESKTOP.md) · [简体中文](./quick-tasks.zh-CN.md)

Try making a short weekly report from a spreadsheet. You can do this without setting up a project yourself.

## Create a first draft

1. Drop files into the window or choose **Quick task → Choose files**. For example, add the weekly sales sheet and a slide template. Only select files you can share with the chosen provider.
2. Describe the output. Try “Make a three-slide report. Keep the originals, show the source cells and give each slide one takeaway.” Check the suggested task type. Other choices include spreadsheets, documents, batch renaming and a general task.
3. Under **Assign to**, choose an agent or team. Use **Change destination** if necessary. Leave **Try a sample first** on and click **Make sample**. Turning off the sample sends the whole task when you choose **Start task**.
4. Open the output in `Results/`. Check the first slide, ten rows, paragraph or proposed filename map. Choose **Revise sample** or [mark the area to change](#inspect-and-mark-up-a-result). When ready, **Approve and complete** sends a separate request to finish.
5. Use **Refresh files** or **See all files** to inspect the final result. For a recurring report, [save it as a tool](#reuse-a-successful-task). Check the actual files before distributing them.

Ekiden needs Git and at least one local agent. It creates a separate folder and Git repository, copies up to 200 files (256 MiB total) to `Inputs/` and excludes that folder from ordinary Git staging. Batch renaming asks for renamed copies. The agent carries out the sample and file handling instructions. Check the output before approving.

## Inspect and mark up a result

**Adaptive layout** gives the conversation and preview room according to the active file. Change the split from the menu, drag the divider or use its arrow keys. Double-click to reset.
| File | What to check |
| --- | --- |
| PPTX, DOCX or PDF | Browse slides or read the document. The file limit is 24 MiB. |
| XLSX | Select a cell for its address, formula and saved result. Compare revisions to see changed cells on this page. Formulas are read without recalculation. |
| CSV, TSV or plain text | Select a table cell for its address. Text files can be up to 256 KiB. |

The 24 MiB limit applies to all supported Office documents. Expanded contents have additional limits. Previews are static. Verify fonts, charts, hidden content and final layout in the original application before distributing.

### Request a change in one area

1. Open a saved preview. Select **Mark up** and drag a rectangle, or press `Enter` to select the visible area.
2. Enter a precise request such as “Align this total with the column above it.” Use **Position only** or **With image**, check the crop and choose **Add to draft**. Position includes the filename and revision. Only share a screenshot with a trusted agent that can read local images.
3. Review up to four marks before sending. Remove any you want to exclude. Reselect the area if the file has changed.
4. After an edit, use **Compare area** and choose a mark to inspect both versions. The highlight is relative to the original selection and can shift if the layout changes. The client keeps a limited comparison history in memory. Closing the window clears the marks. A shared crop uses a temporary file during the turn. The provider can retain submitted content.

## Follow numbers back to their sources

1. Save a Markdown document or PPTX. Open **Data sources → Link a number**. Select the displayed number, a CSV or XLSX file, the sheet if needed and up to 64 source cells.
2. Choose the calculation and select **Check value**. For growth enter the current cell first, then the previous cell. A value of 1,326 in `B3` and 1,000 in `B2` gives 32.6% with `B3, B2`. If it matches the document, select **Confirm link**.
3. Click the underlined number to inspect the source and calculation. When a source changes, check each affected document, deselect numbers to leave alone and choose **Update selection → Confirm update**. Use **Relink** if surrounding text changes, or **Unlink** to stop tracking a number.

A Quick task agent can supply source references. Ekiden checks the file, location and displayed value before accepting a unique match. Each update rechecks and replaces one file at a time. If a concurrent edit stops a batch, reopen the files to see which updates completed.

- Supported operations include direct values, sums, differences, ratios and growth. Saved numeric formula results are used as-is. Recalculate and save in Excel first if needed.
- Updates cover plain Markdown numbers and individual PowerPoint text runs. Code, uncertain locations, split numbers and unsupported packages can be skipped. Source workbooks and files in `Inputs/` stay untouched. Check final slide layout after changing digit widths.
- A project can track up to 256 numbers in 32 files. Inspection limits include 24 MiB per file, 2 MiB per Markdown document, 64 MiB of source and result bytes, and 96 MiB of expanded Office content.

## Reuse a successful task

1. Open **… → Save as a tool** beside a finished reply or cruise result. Finish a sample before saving. Edit the steps, required file extensions, criteria, decisions and optional agent, team or skill choices. Remove private details.
2. Choose **Quick task → My tools**. Check the saved steps, replace the source files, choose who handles this run and review the draft. If a team or skill has changed, confirm the selection again. An unchanged sample file cannot count as a required new output.
3. From the tool's menu, edit its steps and save a new version, open the original task or use **Restore as a new version** in the version history. You can delete an unused tool. Run a fresh sample to judge changes to instructions and layout.

Ekiden checks local fingerprints and formats against the original Quick task sample when available, without a model call. The results pane also looks in subfolders of `Results/`. It skips hidden metadata. Each inventory covers up to 200 files in 64 directories, down to eight levels. Sample checks read at most 256 MB each for inputs and outputs. A link, an oversized inventory or an unreadable file leaves the sample unconfirmed.

[Set acceptance checks](./acceptance.md) · [Preview other file types](./files.md)
