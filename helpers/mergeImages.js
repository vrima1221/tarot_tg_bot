import sharp from "sharp"

export const mergeImages = async (imageUrls) => {
  const buffers = await Promise.all(
    imageUrls.map(async (url) => {
      const res = await fetch(url);      
      if (!res.ok) throw new Error(`Failed to fetch image ${url}`);
      return Buffer.from(await res.arrayBuffer());
    })
  );

  // Resize all to same height
  const resized = await Promise.all(
    buffers.map(buf => sharp(buf).resize({ height: 600 }).toBuffer())
  );

  const metas = await Promise.all(resized.map(buf => sharp(buf).metadata()));
  const totalWidth = metas.reduce((sum, m) => sum + m.width, 0);
  const height = Math.max(...metas.map(m => m.height));

  let composite = sharp({
    create: {
      width: totalWidth,
      height,
      channels: 4,
      background: { r: 255, g: 255, b: 255, alpha: 1 }
    }
  });

  // Composite each image at the right x offset
  let x = 0;
  const layers = resized.map((buf, i) => {
    const layer = { input: buf, top: 0, left: x };
    x += metas[i].width;
    return layer;
  });

  const resultBuffer = await composite.composite(layers).png().toBuffer();

  return resultBuffer
} 