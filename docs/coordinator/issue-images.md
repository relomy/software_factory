# Issue images

An issue that holds a mock-up or a screenshot reaches the agents as a link, and the sandbox holds no GitHub credential, so a link to an image in a private repository answers 404 there. Before the first model phase of `run --issue`, and of `review --pr` (the automatic review) for the issue the review already reads as its source issue, the coordinator downloads the images of the issue body and names the files in the prompt. A correction that follows from a review gets the same files. `run --review-pr` gets no images: it takes a hand-written task file and reads no issue. A pull request with no source issue, or whose issue has no image, gets the prompts it always had, and a closing reference that names a pull request downloads nothing. `coordinator/issue-images.ts` does the download; `coordinator/issue-fetcher.ts` calls it.

## How an image is downloaded

1. The issue is read as rendered HTML: `gh api -H "Accept: application/vnd.github.html+json" repos/{owner}/{repo}/issues/{number}`, with the run's own token inside `gh`. Only this call carries a credential, and it goes to `api.github.com`.
2. The images are found in the issue body (a Markdown image or an HTML `img` tag), each with its alt text and its line. A comment's images are not read.
3. Each is matched to a signed address in `body_html` on `private-user-images.githubusercontent.com`. The file name there is `<number>-<attachment id>.<ext>`, so the match is on the whole id after the number, never on a prefix. A public repository's issue renders the same signed form (captured from a public issue). An address with no signed match is fetched from its own address.
4. The address is fetched at once, with no credential. A signed address expires after about five minutes, so none is stored, printed or recorded.

Documented by GitHub ([Get an issue](https://docs.github.com/en/rest/issues/issues#get-an-issue), custom media types): the `application/vnd.github.html+json` media type and the `body_html` field. Observed on 2026-12-18 and not documented: the `img` addresses in `body_html` are signed `private-user-images.githubusercontent.com` addresses named `<number>-<attachment id>.<ext>` that expire after about 300 seconds, and a public repository's issue renders the same signed form. A public attachment's own address also answers without a login: 302 to `github-production-user-asset-6210df.s3.amazonaws.com`, then 200. The tests use the captured `body_html` of a private and a public issue (only the `jwt` value, and in the private one the alt text, id and numbers, changed); the fallback to the body's own address is the less common path.

## The inputs folder

`<state directory>/inputs/<task id>/`, replaced each time the issue is read for that task id. A `run --issue` task id is fixed by the issue, so a rerun replaces the folder. A `review --pr` task id is new for every review (`review-<pr>-<hex>`), so each review keeps its own folder and the next review does not replace it; `prune` does not remove `inputs/`, so these folders stay until the operator deletes them. The coordinator names the files `image-<n>.png` or `image-<n>.jpg`; no name comes from the issue, and the files are mode 0444.

- It is read-only in the model and review sandboxes (every sandbox but the checks sandbox) and holds nothing the sandbox may write. It is outside the worktree, so an image cannot be committed by accident.
- It is separate from the runtime directory, where a review's screenshots and evidence are made and from which retained screenshots are published to the pull request. Nothing in the inputs folder is read by that retention or publication.

## Limits and refusals

| Limit               | Value                                                                                                                                                                                                               |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Images per issue    | 8; the rest are named and not fetched                                                                                                                                                                               |
| Size of one file    | 5 MB                                                                                                                                                                                                                |
| Time for all images | 60 seconds                                                                                                                                                                                                          |
| Redirects per image | 5, each checked                                                                                                                                                                                                     |
| Hosts               | `github.com`, `user-images.githubusercontent.com`, `private-user-images.githubusercontent.com`; redirects may also reach `objects.githubusercontent.com` and `github-production-user-asset-6210df.s3.amazonaws.com` |
| Address             | HTTPS, on the default port, with no login in it; checked for the first address and for every redirect                                                                                                               |
| File type           | PNG or JPEG by file signature, whatever the extension                                                                                                                                                               |

A refused or failed image never fails the run, and neither does a failed read of the rendered issue, unless GitHub refuses the credential itself (401 or 403). The prompt lists it under "could not be downloaded" with its address (without a query string), alt text, place and a fixed reason: the host is not a GitHub image host, the address is not HTTPS, the address names a port, redirected to a host that is not allowed, answered `<status>`, larger than the limit, not a PNG or JPEG image, over the limit of images, timed out, or not downloaded because the time limit was reached. An issue whose rendered text cannot be read names every attachment with that reason. An issue with no image gets the prompts it always had.

## The prompt

The implementation, review (including the first turn of a pull request review) and correction prompts take `{{issueImages}}` after the task request: each file's path, alt text and place as task data, and the instruction to open the images that matter. A mock-up is built to, and the review compares its own screenshots with it. See [the prompts README](../../coordinator/prompts/README.md).
