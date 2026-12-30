# VCF Download Tool GUI

A web GUI for Broadcom's `vcf-download-tool`, because it can't just be me who hates the CLI, can't remember the commands and wants something pretty <3

You upload the CLI, paste in your activation code, tick what you want and click download, the files land in your depot ready for your offline installs and upgrades

![The Releases page](images/overview.png)

## What It Does

- Lists every VCF 9 release, and 5.x, for both VCF and VVF, split into Install and Patch
- Shows what you already have on the depot, and how much space you have left
- Downloads, verifies and deletes files without going near a terminal
- Grabs the extras too, VKR, Supervisor, VKS, DSM, the VCF CLI, and ESX images with vendor add-ons
- Shows download speed, time remaining and a history of what you've pulled down
- Remembers the lists, so browsing is instant, even while something is downloading
- Lets you pick your own colours, one of my favourites

## What's New In 1.6.0

If you're coming from 1.5.2, quite a lot has changed

- **A new look**, everything you pick is now in the top bar, and it's dark mode only
- **Supplemental Downloads**, the OCI artifacts and ESX now have their own page, rather than being buried in the Type dropdown
- **Cached lists**, no more staring at a blank table while the CLI thinks about it
- **Scheduled refresh**, on by default, Sundays at 03:00
- **A much better Downloads page**, with speed, ETA and how long everything took
- **Downloaded detection** now works for VKR, Supervisor, the VCF CLI and Avi
- **Sensible file permissions**, the app no longer sets your whole depot to `777`, see [File Permissions](#file-permissions)

## What You'll Need

- Docker with Compose, or a Kubernetes cluster
- The VCF Download Tool from the Broadcom portal, the `.tar.gz`, don't extract it
- A Broadcom login that can generate an activation code
- Somewhere to put the files, a full set gets big fast, I use NFS as my offline depot mounts the same share
- Outbound access to `dl.broadcom.com`, and for the OCI artifacts, `eapi.broadcom.com` and `vcf.packages.broadcom.com`

I've tested it with these CLI versions

- 9.1.0.0100
- 9.1.0.0400
- 9.1.1.0
- 9.1.2.0

You'll want 9.1.1 or newer to get the OCI artifacts

## Running It With Docker

Grab [docker-compose.yml](docker-compose.yml) and change the `vcf-depot` volume to point at your own storage, mine points at my NAS, as an example

```yaml
volumes:
  vcf-depot:
    driver: local
    driver_opts:
      type: nfs
      o: "addr=192.168.1.4,nolock,soft,rw"
      device: ":/mnt/Sol/General/vcf-depot"
```

For NFS you'll need `nfs-common`, or your distro's version of it, on the Docker host

Then start it up

```bash
docker compose up -d
```

And head to `http://<your-docker-host>:8081`

There are two volumes

- `vcf-token`, your activation code, depot ID, the CLI, the cached lists and the download history
- `vcf-depot`, the downloaded files

The memory limit is set to 1GB with a 768MB heap for the CLI, newer CLIs are hungry, if yours runs out of memory mid download, raise both `mem_limit` and `CLI_JAVA_TOOL_OPTIONS`

## Running It On Kubernetes

The manifests are in [k8s/generic](k8s/generic), before you apply them, change the NFS server and path on the PersistentVolume to your own

```bash
kubectl apply -k k8s/generic/ -n <namespace>
```

This gives you a LoadBalancer Service on port 80 for the GUI

The pod runs as a non root user, `1500:1500`, and meets the restricted Pod Security profile, so your share needs to let that user write to it

## Setting It Up

Click **Settings**, and work down the page

![The Settings page](images/settings.png)

### 1 - Upload The CLI

Choose the `.tar.gz` you downloaded from Broadcom and click **Upload & install**

It gets checked before it replaces anything, so a bad upload won't break a working one, when a new version comes out, just upload it the same way

### 2 - Software Depot ID

Your activation code is tied to a depot ID

If you've used the CLI before, paste your existing ID in and click **Use this ID**, a new one won't work with an old code

If not, click **Generate a new one instead**, give it a minute, and follow the registration link it gives you

### 3 - Activation Code

Paste the code from the Broadcom portal and click **Save**, that's it, the releases will start to appear on the left

The first time round it lists everything in the background, this takes a while, 20-40 minutes for me, you can use the GUI while it does

## Downloading Things

Pick a release on the left, choose your SKU and Type in the top bar, tick what you want and click **Download selected**

Anything you already have is highlighted and marked as Downloaded, you can search by name, and click a column heading to sort

On CLI 9.1.1 and newer the types are **Install** and **Patch**, on older ones you get **Install + Upgrade**, **Install** and **Upgrade**

### Supplemental Downloads

This is the stuff that isn't really tied to one release, pick what you're after from the **Content** dropdown

- vSphere Kubernetes Releases (VKR)
- vSphere Supervisor
- vSphere Kubernetes Service (VKS)
- Supervisor Services
- VCF CLI and plugins
- VCF Services
- Data Services Manager (DSM)
- ESX base images, drivers, vendor add-ons and VMware Tools, for ESX 8.0 and newer

![Supplemental Downloads showing the Kubernetes releases](images/supplemental.png)

Each item is listed once, and the **Listed for release** column shows which VCF releases it belongs to

Its worth noting, the CLI gives no progress for the image part of these downloads, so a big one can look stuck when it isn't, the log will tell you what it's up to

### The Downloads Page

While something is running you get the progress, speed, time taken and ETA, broken down per file, and everything you've downloaded before is underneath

![The Downloads page](images/downloads-history.png)

The CLI only does one thing at a time, so a second download waits its turn

### Checking Your Files

Every binary is checked against Broadcom's published size and SHA-256 once it's downloaded

If a file is cut short, it shows as **Incomplete**, delete it and download it again, you can also tick files you already have and click **Verify selected**

Files that aren't in Broadcom's catalogue, like old ISOs you've copied in yourself, are left alone, and the OCI artifacts and ESX depot aren't covered by this check

## Keeping The Lists Up To Date

The CLI is slow, so the lists are saved after the first time, each table tells you when it was listed

- **Refresh**, on the left, looks for new releases
- **Refresh list**, above a table, updates just that one
- **Full refresh now**, in Settings, does the lot

There's also a scheduled refresh, and you can choose which releases it covers, 5.x is left out by default as it's not going to change much

![Scheduled refresh settings](images/scheduled-refresh.png)

The times use the server's clock, which is normally UTC

## File Permissions

The app doesn't touch the permissions on anything already in your depot

New files copy the permissions of the top depot folder, so if you want to change what you get, change that folder

| Depot Folder | New Files | New Folders |
|---|---|---|
| `777` | `666` | `777` |
| `775` | `664` | `775` |
| `755` | `644` | `755` |
| `700` | `600` | `700` |

New files are owned by user `1500`, if you need them owned by someone else, set a mapall user on the NFS export, or use an inheriting ACL

## Upgrading

For Docker, pull the new image and start it again

```bash
docker compose pull
```

```bash
docker compose up -d
```

For Kubernetes, update the image tag and apply the manifests again

### Kubernetes Users Coming From 1.5.1 Or Older

> [!WARNING]
> Read this before you upgrade, or the CLI upload will fail with `EACCES` or `EPERM`

From 1.5.2 the container no longer runs as root, so an older `vcf-token` PVC is still owned by the wrong user

The `fsGroup` in the manifest may sort this for you, depending on your storage, if not, run this once, as root, from a temporary pod or Job with the PVC mounted

```bash
chown -R 1500:1500 /data/token
```

Docker users don't need to do anything, unless you've forced a `user:` on the container

## Good To Know

- There's **no login** on the GUI, anyone who can reach it can use it, so keep it on a network you trust
- The **Logs** page shows the CLI's own logs, handy when something fails
- This isn't a Broadcom product, and isn't supported by them
