export function drawPlaceholder(canvas: HTMLCanvasElement): void {
  const context = canvas.getContext("2d");
  if (!context) return;

  const render = (time: number) => {
    const t = time / 1000;
    const blink = Math.max(0.12, Math.abs(Math.sin(t * 1.2)) > 0.95 ? 0.08 : 1);
    const bob = Math.sin(t * 1.8) * 4;

    context.clearRect(0, 0, canvas.width, canvas.height);

    context.fillStyle = "rgba(116, 221, 214, 0.14)";
    context.beginPath();
    context.arc(150, 150, 122, 0, Math.PI * 2);
    context.fill();

    context.fillStyle = "#f5dcc4";
    context.beginPath();
    context.arc(150, 165 + bob, 74, 0, Math.PI * 2);
    context.fill();

    context.fillStyle = "#f0c39c";
    context.beginPath();
    context.moveTo(100, 115 + bob);
    context.lineTo(78, 58 + bob);
    context.lineTo(134, 96 + bob);
    context.closePath();
    context.fill();
    context.beginPath();
    context.moveTo(200, 115 + bob);
    context.lineTo(222, 58 + bob);
    context.lineTo(166, 96 + bob);
    context.closePath();
    context.fill();

    context.fillStyle = "#1f2432";
    context.beginPath();
    context.ellipse(122, 160 + bob, 10, 16 * blink, 0, 0, Math.PI * 2);
    context.ellipse(178, 160 + bob, 10, 16 * blink, 0, 0, Math.PI * 2);
    context.fill();

    context.strokeStyle = "#1f2432";
    context.lineWidth = 5;
    context.lineCap = "round";
    context.beginPath();
    context.moveTo(150, 172 + bob);
    context.lineTo(150, 188 + bob);
    context.stroke();

    context.beginPath();
    context.moveTo(134, 199 + bob);
    context.quadraticCurveTo(150, 214 + bob, 166, 199 + bob);
    context.stroke();

    context.fillStyle = "#ff9151";
    context.beginPath();
    context.arc(150, 210 + bob, 18 + Math.sin(t * 6) * 2, 0, Math.PI * 2);
    context.fill();

    context.strokeStyle = "rgba(255, 255, 255, 0.08)";
    context.lineWidth = 2;
    context.beginPath();
    context.arc(150, 150, 122, 0, Math.PI * 2);
    context.stroke();

    requestAnimationFrame(render);
  };

  requestAnimationFrame(render);
}
